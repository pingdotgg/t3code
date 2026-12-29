import type {
  DesignCatalogApp,
  DesignCatalog,
  DesignCatalogEntry,
  DesignCatalogKind,
} from "./DesignCatalogTypes.ts";

const STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "app",
  "are",
  "as",
  "at",
  "be",
  "build",
  "by",
  "can",
  "for",
  "from",
  "how",
  "i",
  "in",
  "into",
  "is",
  "it",
  "its",
  "make",
  "need",
  "of",
  "on",
  "or",
  "should",
  "that",
  "the",
  "then",
  "this",
  "to",
  "user",
  "users",
  "want",
  "when",
  "with",
  "we",
  "my",
  "our",
  "ui",
  "ux",
]);

/** Lowercase letters and digits only, so "Bottom Sheet" and "bottom-sheet" are one key. */
export const normalizeKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

const stem = (word: string) =>
  word.length > 4 && word.endsWith("ies")
    ? `${word.slice(0, -3)}y`
    : word.length > 3 && word.endsWith("s") && !word.endsWith("ss")
      ? word.slice(0, -1)
      : word;

const tokenize = (value: string): ReadonlyArray<string> =>
  value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word))
    .map(stem);

const DEFAULT_KINDS: ReadonlyArray<DesignCatalogKind> = ["shot", "appsite"];

export interface SearchInput {
  readonly query?: string | undefined;
  /** Every tag must be on the entry. */
  readonly tags?: ReadonlyArray<string> | undefined;
  /** A tag of the entry's Patterns group, such as "Bottom Sheet". */
  readonly pattern?: string | undefined;
  readonly app?: string | undefined;
  readonly category?: string | undefined;
  readonly kinds?: ReadonlyArray<DesignCatalogKind> | undefined;
}

export interface Ranked {
  readonly entry: DesignCatalogEntry;
  readonly score: number;
}

interface Prepared {
  readonly title: ReadonlySet<string>;
  readonly tags: ReadonlySet<string>;
  readonly patterns: ReadonlySet<string>;
  readonly app: ReadonlySet<string>;
  readonly category: ReadonlySet<string>;
  readonly text: ReadonlySet<string>;
  readonly tagKeys: ReadonlySet<string>;
  readonly patternKeys: ReadonlySet<string>;
}

const prepared = new WeakMap<DesignCatalogEntry, Prepared>();

function prepare(entry: DesignCatalogEntry): Prepared {
  const cached = prepared.get(entry);
  if (cached !== undefined) return cached;
  const patternTags = entry.groups?.patterns ?? [];
  const next: Prepared = {
    title: new Set(tokenize(entry.title)),
    tags: new Set(entry.tags.flatMap(tokenize)),
    patterns: new Set(patternTags.flatMap(tokenize)),
    app: new Set(tokenize(entry.app)),
    category: new Set(tokenize(entry.category ?? "")),
    text: new Set(tokenize(`${entry.summary} ${entry.behavior}`)),
    tagKeys: new Set(entry.tags.map(normalizeKey)),
    patternKeys: new Set(patternTags.map(normalizeKey)),
  };
  prepared.set(entry, next);
  return next;
}

const TITLE_WEIGHT = 3;
const TAG_WEIGHT = 4;
const PATTERN_BONUS = 2;
const APP_WEIGHT = 3;
const CATEGORY_WEIGHT = 2;
const TEXT_WEIGHT = 1;
const PHRASE_BONUS = 6;

/** How well `entry` answers `query`; 0 when no word of it appears. */
function scoreEntry(
  entry: DesignCatalogEntry,
  words: ReadonlyArray<string>,
  queryKey: string,
): number {
  if (words.length === 0) return 0;
  const parts = prepare(entry);
  let score = 0;
  for (const word of words) {
    if (parts.title.has(word)) score += TITLE_WEIGHT;
    if (parts.tags.has(word)) score += TAG_WEIGHT;
    if (parts.patterns.has(word)) score += PATTERN_BONUS;
    if (parts.app.has(word)) score += APP_WEIGHT;
    if (parts.category.has(word)) score += CATEGORY_WEIGHT;
    if (parts.text.has(word)) score += TEXT_WEIGHT;
  }
  // A multi-word tag named whole in the query ("bottom sheet") is a stronger signal than its words.
  for (const key of parts.tagKeys) {
    if (key.length > 4 && queryKey.includes(key)) score += PHRASE_BONUS;
  }
  return score;
}

function passesFilters(entry: DesignCatalogEntry, input: SearchInput): boolean {
  const kinds = input.kinds ?? DEFAULT_KINDS;
  if (!kinds.includes(entry.kind)) return false;
  const parts = prepare(entry);
  if (input.tags?.some((tag) => !parts.tagKeys.has(normalizeKey(tag)))) return false;
  if (input.pattern !== undefined && !parts.patternKeys.has(normalizeKey(input.pattern))) {
    return false;
  }
  if (input.app !== undefined && !normalizeKey(entry.app).includes(normalizeKey(input.app))) {
    return false;
  }
  if (
    input.category !== undefined &&
    normalizeKey(entry.category ?? "") !== normalizeKey(input.category)
  ) {
    return false;
  }
  return true;
}

/** Entries that pass every filter, best first. With no query they keep the catalog's order. */
export function rankEntries(catalog: DesignCatalog, input: SearchInput): ReadonlyArray<Ranked> {
  const words = tokenize(input.query ?? "");
  const queryKey = normalizeKey(input.query ?? "");
  const hasQuery = words.length > 0;
  const ranked: Array<Ranked> = [];
  for (const entry of catalog.entries) {
    if (!passesFilters(entry, input)) continue;
    const score = hasQuery ? scoreEntry(entry, words, queryKey) : 1;
    if (score > 0) ranked.push({ entry, score });
  }
  return ranked.toSorted((a, b) => b.score - a.score);
}

const tagSimilarity = (a: DesignCatalogEntry, b: DesignCatalogEntry) => {
  const left = new Set(a.tags.map(normalizeKey));
  const right = new Set(b.tags.map(normalizeKey));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const tag of left) if (right.has(tag)) shared += 1;
  return shared / (left.size + right.size - shared);
};

export interface PatternPick {
  readonly entry: DesignCatalogEntry;
  readonly role: "closest match" | "different angle";
}

/**
 * The best match for a task, then entries that cover it differently: another app, and tags that
 * mostly do not repeat what is already picked. The upstream library's own guide says to read one close match
 * and one example that handles a different constraint.
 */
export function pickPatterns(
  catalog: DesignCatalog,
  task: string,
  count: number,
  kinds?: ReadonlyArray<DesignCatalogKind>,
): ReadonlyArray<PatternPick> {
  const ranked = rankEntries(catalog, { query: task, kinds });
  const first = ranked[0];
  if (first === undefined) return [];
  const picks: Array<PatternPick> = [{ entry: first.entry, role: "closest match" }];
  const floor = first.score * 0.3;
  const usable = ranked.slice(1).filter((candidate) => candidate.score >= floor);
  for (const similarityLimit of [0.5, 1.01]) {
    for (const { entry } of usable) {
      if (picks.length >= count) break;
      if (picks.some((pick) => pick.entry.code === entry.code)) continue;
      if (picks.some((pick) => normalizeKey(pick.entry.app) === normalizeKey(entry.app))) continue;
      if (picks.some((pick) => tagSimilarity(pick.entry, entry) >= similarityLimit)) continue;
      picks.push({ entry, role: "different angle" });
    }
  }
  return picks;
}

export interface TaxonomyRow {
  readonly name: string;
  readonly group: string;
  readonly count: number;
}

const GROUPS = ["Gestures", "Patterns", "Effects", "Elements"] as const;
export type TagGroup = (typeof GROUPS)[number] | "Motion" | "Other";

/** Tags with the group they belong to and how many entries carry them, most used first. */
export function listTags(
  catalog: DesignCatalog,
  options: { readonly group?: string | undefined; readonly query?: string | undefined },
): ReadonlyArray<TaxonomyRow> {
  const counts = new Map<string, { name: string; group: TagGroup; count: number }>();
  for (const entry of catalog.entries) {
    const grouped = new Map<string, TagGroup>();
    if (entry.groups !== undefined) {
      const { gestures, patterns, effects, elements } = entry.groups;
      for (const [names, group] of [
        [gestures, "Gestures"],
        [patterns, "Patterns"],
        [effects, "Effects"],
        [elements, "Elements"],
      ] as const) {
        for (const name of names) grouped.set(normalizeKey(name), group);
      }
    }
    for (const tag of entry.tags) {
      const key = normalizeKey(tag);
      const group: TagGroup = entry.kind === "motion" ? "Motion" : (grouped.get(key) ?? "Other");
      const slot = `${group}:${key}`;
      const existing = counts.get(slot);
      if (existing === undefined) counts.set(slot, { name: tag, group, count: 1 });
      else existing.count += 1;
    }
  }
  const wanted = options.group === undefined ? undefined : normalizeKey(options.group);
  const query = options.query === undefined ? undefined : normalizeKey(options.query);
  return [...counts.values()]
    .filter((row) => wanted === undefined || normalizeKey(row.group) === wanted)
    .filter((row) => query === undefined || normalizeKey(row.name).includes(query))
    .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export interface CategoryRow {
  readonly name: string;
  readonly apps: number;
  readonly interactions: number;
}

export function listCategories(catalog: DesignCatalog): ReadonlyArray<CategoryRow> {
  const rows = new Map<string, { name: string; apps: number; interactions: number }>();
  const row = (name: string) => {
    const key = normalizeKey(name);
    const existing = rows.get(key);
    if (existing !== undefined) return existing;
    const created = { name, apps: 0, interactions: 0 };
    rows.set(key, created);
    return created;
  };
  for (const app of catalog.apps) if (app.category !== undefined) row(app.category).apps += 1;
  for (const entry of catalog.entries) {
    if (entry.category !== undefined) row(entry.category).interactions += 1;
  }
  return [...rows.values()].toSorted((a, b) => b.interactions - a.interactions);
}

export interface AppRow {
  readonly app: DesignCatalogApp;
  readonly interactions: number;
}

/** Apps matching `query` and `category`, with how many catalog entries each has. */
export function findApps(
  catalog: DesignCatalog,
  options: { readonly query?: string | undefined; readonly category?: string | undefined },
): ReadonlyArray<AppRow> {
  const perApp = new Map<string, number>();
  for (const entry of catalog.entries) {
    const key = normalizeKey(entry.app);
    perApp.set(key, (perApp.get(key) ?? 0) + 1);
  }
  const query = options.query === undefined ? "" : normalizeKey(options.query);
  const words = tokenize(options.query ?? "");
  const category = options.category === undefined ? undefined : normalizeKey(options.category);
  return catalog.apps
    .filter((app) => category === undefined || normalizeKey(app.category ?? "") === category)
    .map((app) => {
      const key = normalizeKey(app.name);
      let score = 1;
      if (query !== "") {
        const introWords = new Set(tokenize(app.intro ?? ""));
        score =
          (key === query ? 10 : key.includes(query) ? 6 : 0) +
          words.filter((word) => introWords.has(word)).length;
      }
      return { app, interactions: perApp.get(key) ?? 0, score };
    })
    .filter((row) => row.score > 0)
    .toSorted((a, b) => b.score - a.score || b.interactions - a.interactions)
    .map(({ app, interactions }) => ({ app, interactions }));
}

export const findEntry = (catalog: DesignCatalog, code: string) =>
  catalog.entries.find((entry) => entry.code === code);

export const findApp = (catalog: DesignCatalog, name: string) => {
  const key = normalizeKey(name);
  return (
    catalog.apps.find((app) => normalizeKey(app.name) === key) ??
    catalog.apps.find((app) => normalizeKey(app.name).includes(key))
  );
};
