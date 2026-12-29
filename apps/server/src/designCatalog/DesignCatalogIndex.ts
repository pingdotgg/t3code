import { entryGuidePath } from "./DesignCatalogUrls.ts";
import type {
  DesignCatalogApp,
  DesignCatalog,
  DesignCatalogEntry,
  DesignCatalogKind,
} from "./DesignCatalogTypes.ts";

const BEHAVIOR_LIMIT = 500;
const SUMMARY_LIMIT = 300;

/** The index files of the repository, as parsed JSON. Anything that is not the expected shape is skipped. */
export interface DesignCatalogRawIndex {
  readonly shots: unknown;
  readonly appsites: unknown;
  readonly motion: unknown;
  readonly apps: unknown;
  readonly guides: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value)
    ? value.flatMap((item) => (typeof item === "string" && item.trim() !== "" ? [item.trim()] : []))
    : [];

const records = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value) ? value.filter(isRecord) : [];

const clip = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit - 1).trimEnd()}…`;

const IMAGE_FILE = /\.(?:png|jpe?g|webp|gif)$/i;

function mediaOf(record: Record<string, unknown>) {
  const media = records(record.media);
  const posterFile = media.map((item) => text(item.file)).find((file) => IMAGE_FILE.test(file));
  const video = media.find((item) => text(item.file).toLowerCase().endsWith(".mp4"));
  const quality = video !== undefined && isRecord(video.quality) ? video.quality : undefined;
  const number = (value: unknown) => {
    const parsed = typeof value === "string" ? Number(value) : value;
    return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };
  return {
    poster: posterFile,
    video: video === undefined ? undefined : text(video.file) || undefined,
    sourceVideo: video === undefined ? undefined : text(video.url) || undefined,
    width: number(quality?.width),
    height: number(quality?.height),
    seconds: number(quality?.duration),
  };
}

function groupsOf(record: Record<string, unknown>): DesignCatalogEntry["groups"] {
  const groups = record.interaction_groups;
  if (!isRecord(groups)) return undefined;
  const parsed = {
    gestures: strings(groups.Gestures),
    patterns: strings(groups.Patterns),
    effects: strings(groups.Effects),
    elements: strings(groups.Elements),
  };
  return Object.values(parsed).some((list) => list.length > 0) ? parsed : undefined;
}

function entryOf(
  record: Record<string, unknown>,
  kind: DesignCatalogKind,
  guides: Record<string, unknown>,
): DesignCatalogEntry | undefined {
  const code = text(record.reference_code);
  const title = text(record.title);
  if (!/^\d{10}$/.test(code) || title === "") return undefined;
  const fields = isRecord(record.fields) ? record.fields : {};
  const category = text(record.Category);
  const groups = groupsOf(record);
  const media = mediaOf(record);
  return {
    code,
    kind,
    source: text(record.id),
    title,
    app: text(record.app) || "Unknown",
    ...(category === "" ? {} : { category }),
    tags: kind === "motion" ? strings(record.motion_tags) : strings(record.Interaction),
    ...(groups === undefined ? {} : { groups }),
    summary: clip(text(fields["Short Description"]), SUMMARY_LIMIT),
    behavior: clip(text(fields["Long Description"]), BEHAVIOR_LIMIT),
    ...(media.poster === undefined ? {} : { poster: media.poster }),
    ...(media.video === undefined ? {} : { video: media.video }),
    ...(media.sourceVideo === undefined ? {} : { sourceVideo: media.sourceVideo }),
    ...(media.width === undefined ? {} : { width: media.width }),
    ...(media.height === undefined ? {} : { height: media.height }),
    ...(media.seconds === undefined ? {} : { seconds: media.seconds }),
    guide: text(guides[code]) || entryGuidePath(code),
  };
}

/**
 * Reduces the repository's index files to the catalog the tools read. The app list comes from the
 * guide index, which names more apps than the app records do (product names of app sites and
 * motion pieces), and takes category and intro from the records where they exist.
 */
export function buildCatalog(
  raw: DesignCatalogRawIndex,
  meta: { readonly revision: string; readonly fetchedAt: number },
): DesignCatalog {
  const guideIndex = isRecord(raw.guides) ? raw.guides : {};
  const entryGuides = isRecord(guideIndex.entries) ? guideIndex.entries : {};
  const appGuides = isRecord(guideIndex.apps) ? guideIndex.apps : {};
  const sections: ReadonlyArray<readonly [DesignCatalogKind, unknown]> = [
    ["shot", raw.shots],
    ["appsite", raw.appsites],
    ["motion", raw.motion],
  ];
  const seen = new Set<string>();
  const entries = sections.flatMap(([kind, section]) =>
    records(section).flatMap((record) => {
      const entry = entryOf(record, kind, entryGuides);
      if (entry === undefined || seen.has(entry.code)) return [];
      seen.add(entry.code);
      return [entry];
    }),
  );

  const apps = new Map<string, DesignCatalogApp>();
  for (const record of records(raw.apps)) {
    const name = text(record.app) || text(record.title);
    const code = text(record.reference_code);
    if (name === "") continue;
    const fields = isRecord(record.fields) ? record.fields : {};
    const category = text(record.Category);
    const intro = text(fields.Intro);
    apps.set(name, {
      name,
      ...(code === "" ? {} : { code }),
      ...(category === "" ? {} : { category }),
      ...(intro === "" ? {} : { intro: clip(intro, SUMMARY_LIMIT) }),
      guide: text(appGuides[name]) || (code === "" ? "" : entryGuidePath(code)),
    });
  }
  for (const [name, guide] of Object.entries(appGuides)) {
    if (apps.has(name) || typeof guide !== "string") continue;
    apps.set(name, { name, guide });
  }
  return {
    version: 1,
    revision: meta.revision,
    fetchedAt: meta.fetchedAt,
    entries,
    apps: [...apps.values()].filter((app) => app.guide !== ""),
  };
}
