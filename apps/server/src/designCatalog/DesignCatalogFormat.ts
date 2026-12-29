import * as DateTime from "effect/DateTime";

import type { DesignCatalog, DesignCatalogEntry } from "./DesignCatalogTypes.ts";
import { KIND_LABEL } from "./DesignCatalogTypes.ts";
import type {
  AppRow,
  CategoryRow,
  PatternPick,
  Ranked,
  TaxonomyRow,
} from "./DesignCatalogSearch.ts";
import { blobUrl, libraryPath, rawUrl } from "./DesignCatalogUrls.ts";

const clip = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit - 1).trimEnd()}…`;

const TAGS_SHOWN = 8;

const tagLine = (tags: ReadonlyArray<string>) =>
  tags.length <= TAGS_SHOWN
    ? tags.join(", ")
    : `${tags.slice(0, TAGS_SHOWN).join(", ")}, +${tags.length - TAGS_SHOWN}`;

const heading = (entry: DesignCatalogEntry) =>
  entry.title.toLowerCase().startsWith(entry.app.toLowerCase())
    ? entry.title
    : `${entry.app}: ${entry.title}`;

export const isoDay = (epochMillis: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(epochMillis)).slice(0, 10);

const entryLine = (entry: DesignCatalogEntry) =>
  `${entry.code} · ${KIND_LABEL[entry.kind]} · ${heading(entry)}${
    entry.category === undefined ? "" : ` · ${entry.category}`
  }\n   ${tagLine(entry.tags)}${entry.tags.length > 0 && entry.summary !== "" ? ". " : ""}${clip(entry.summary, 140)}`;

/** Where the next page starts, or undefined at the end. */
const nextOffset = (offset: number, shown: number, total: number) =>
  offset + shown < total ? offset + shown : undefined;

export function formatSearch(
  results: ReadonlyArray<Ranked>,
  page: { readonly offset: number; readonly limit: number },
): { readonly text: string; readonly next?: string } {
  const total = results.length;
  const slice = results.slice(page.offset, page.offset + page.limit);
  if (slice.length === 0) {
    return {
      text:
        total === 0
          ? "No interaction matches. Loosen a filter, or call designcatalog_list_tags to see the tag names that exist."
          : `Nothing past ${total} results.`,
    };
  }
  const following = nextOffset(page.offset, slice.length, total);
  const header = `${total} match${total === 1 ? "" : "es"}, showing ${page.offset + 1}-${page.offset + slice.length}.`;
  return {
    text: [header, ...slice.map(({ entry }) => entryLine(entry))].join("\n"),
    ...(following === undefined
      ? {}
      : { next: `Repeat the call with offset ${following} for more.` }),
  };
}

export function formatPatterns(
  task: string,
  picks: ReadonlyArray<{
    readonly pick: PatternPick;
    readonly behavior: string;
    readonly checks: ReadonlyArray<string>;
    readonly guideUrl: string;
  }>,
): string {
  if (picks.length === 0) {
    return `Nothing in the catalog matches "${clip(task, 80)}". Try the pattern's usual name (carousel, bottom sheet, pull to refresh) or call designcatalog_list_tags.`;
  }
  const blocks = picks.map(({ pick, behavior, checks, guideUrl }, index) => {
    const { entry } = pick;
    return [
      `${index + 1}. ${pick.role}: ${entry.code} · ${heading(entry)}`,
      `   Tags: ${tagLine(entry.tags)}`,
      `   Behavior: ${behavior}`,
      ...checks.map((check) => `   Check: ${check}`),
      `   Guide: ${guideUrl}`,
    ].join("\n");
  });
  return [
    ...blocks,
    "Next: designcatalog_get_guide for the full guide, designcatalog_get_media for the recording. Before coding, settle the trigger, what stays anchored between the start and end states, and how the motion settles; keep the target project's own design system.",
  ].join("\n\n");
}

const dimensions = (entry: DesignCatalogEntry) =>
  [
    entry.width !== undefined && entry.height !== undefined
      ? `${entry.width}x${entry.height}`
      : undefined,
    entry.seconds === undefined ? undefined : `${entry.seconds.toFixed(1)} s`,
  ]
    .filter((part) => part !== undefined)
    .join(", ");

export function formatMedia(entry: DesignCatalogEntry, revision: string): string {
  const lines = [`${entry.code} · ${heading(entry)}`];
  if (entry.video === undefined && entry.poster === undefined) {
    lines.push("No recording or screenshot is indexed for this entry.");
  }
  if (entry.video !== undefined) {
    const path = libraryPath(entry.video);
    lines.push(
      `Recording${dimensions(entry) === "" ? "" : ` (${dimensions(entry)})`}:`,
      `  watch (plays in a browser): ${blobUrl(revision, path)}`,
      `  download (mp4): ${rawUrl(revision, path)}`,
    );
    if (entry.sourceVideo !== undefined) lines.push(`  original host: ${entry.sourceVideo}`);
  }
  if (entry.poster !== undefined) {
    lines.push(`Screenshot (first frame): ${rawUrl(revision, libraryPath(entry.poster))}`);
  }
  lines.push(`Guide: ${blobUrl(revision, entry.guide)}`);
  return lines.join("\n");
}

export function formatApps(
  rows: ReadonlyArray<AppRow>,
  page: { readonly offset: number; readonly limit: number },
): { readonly text: string; readonly next?: string } {
  const slice = rows.slice(page.offset, page.offset + page.limit);
  if (slice.length === 0) return { text: "No app matches." };
  const following = nextOffset(page.offset, slice.length, rows.length);
  const line = ({ app, interactions }: AppRow) =>
    `${app.name}${app.category === undefined ? "" : ` · ${app.category}`} · ${interactions} ${interactions === 1 ? "entry" : "entries"}${
      app.intro === undefined ? "" : `\n   ${clip(app.intro, 140)}`
    }`;
  return {
    text: [
      `${rows.length} app${rows.length === 1 ? "" : "s"}, showing ${page.offset + 1}-${page.offset + slice.length}.`,
      ...slice.map(line),
    ].join("\n"),
    ...(following === undefined
      ? {}
      : { next: `Repeat the call with offset ${following} for more.` }),
  };
}

export function formatTags(
  rows: ReadonlyArray<TaxonomyRow>,
  limit: number,
): { readonly text: string; readonly next?: string } {
  if (rows.length === 0) return { text: "No tag matches." };
  const shown = rows.slice(0, limit);
  const byGroup = new Map<string, Array<string>>();
  for (const row of shown)
    byGroup.set(row.group, [...(byGroup.get(row.group) ?? []), `${row.name} ${row.count}`]);
  const lines = [...byGroup].map(([group, items]) => `${group}: ${items.join(", ")}`);
  return {
    text: lines.join("\n"),
    ...(rows.length > shown.length
      ? { next: `${rows.length - shown.length} more tags. Narrow with query or group.` }
      : {}),
  };
}

export const formatCategories = (rows: ReadonlyArray<CategoryRow>) =>
  rows.map((row) => `${row.name} · ${row.apps} apps · ${row.interactions} interactions`).join("\n");

export function formatStatus(catalog: DesignCatalog | undefined, guidesCached: number): string {
  if (catalog === undefined) {
    return "No catalog is cached yet. It downloads from GitHub (about 20 MB) the first time a design catalog tool needs it; designcatalog_refresh_catalog starts it now.";
  }
  const counts = { shot: 0, appsite: 0, motion: 0 };
  for (const entry of catalog.entries) counts[entry.kind] += 1;
  return [
    `Design catalog at commit ${catalog.revision.slice(0, 10)}, fetched ${isoDay(catalog.fetchedAt)}.`,
    `${counts.shot} shots, ${counts.appsite} app sites, ${counts.motion} motion pieces, ${catalog.apps.length} apps. ${guidesCached} guides cached.`,
  ].join("\n");
}
