import type { Translation } from "gt-i18n/types";

export const languageCatalogKeys = ["messages", "mobileMessages", "desktopMessages"] as const;
type CatalogKey = (typeof languageCatalogKeys)[number];
type Surface = "web" | "mobile";
type Catalog = Record<string, Translation>;
export type LanguageSources = Record<CatalogKey, Record<string, unknown>>;
type ReviewCatalogs = Partial<Record<CatalogKey, Record<string, unknown>>>;

export interface CustomLanguage {
  readonly locale: string;
  readonly name: string;
  readonly messages: Record<string, Translation>;
  readonly total: number;
  readonly desktopMessages?: Record<string, string>;
  readonly companionMessages?: Catalog;
  readonly review?: ReviewCatalogs;
  readonly coverage?: LanguageCoverage;
}

export type LanguageCoverage = Record<
  CatalogKey,
  {
    readonly missing: number;
    readonly added: number;
    readonly updated: number;
    readonly removed: number;
    readonly review: number;
  }
>;

export const MAX_LANGUAGE_FILE_BYTES = 4 * 1024 * 1024;

export function resetGTLocaleRegistry(): void {
  // GT 11 keeps the first config and cache. Drop those two slots before reinitializing.
  const registry = (
    globalThis as typeof globalThis & {
      __generaltranslation?: { i18n?: { i18nConfig?: unknown; i18nCache?: unknown } };
    }
  ).__generaltranslation?.i18n;
  if (!registry) return;
  delete registry.i18nConfig;
  delete registry.i18nCache;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Keep the source's tags and variable references. Translated siblings can be reordered.
function matchesSource(value: unknown, source: unknown): boolean {
  if (typeof source === "string") return typeof value === "string" && value.trim() !== "";
  if (Array.isArray(source)) {
    if (!Array.isArray(value)) return false;
    const nodes = source.filter((entry) => typeof entry !== "string");
    for (const entry of value) {
      if (typeof entry === "string") continue;
      const index = nodes.findIndex((node) => matchesSource(entry, node));
      if (index < 0) return false;
      nodes.splice(index, 1);
    }
    return nodes.length === 0;
  }
  if (!isRecord(source)) return value === source;
  return (
    isRecord(value) &&
    Object.keys(source).length === Object.keys(value).length &&
    Object.entries(source).every(
      ([key, child]) =>
        Object.hasOwn(value, key) &&
        (key === "c"
          ? matchesSource(value[key], child)
          : key === "d" && isRecord(child) && isRecord(value[key])
            ? matchesBranchData(value[key], child)
            : value[key] === child),
    )
  );
}

function matchesBranchData(
  value: Record<string, unknown>,
  source: Record<string, unknown>,
): boolean {
  const branches = source.b;
  const translated = value.b;
  return (
    Object.keys(source).length === Object.keys(value).length &&
    Object.entries(source).every(([key, child]) => key === "b" || value[key] === child) &&
    isRecord(branches) &&
    isRecord(translated) &&
    Object.keys(branches).length === Object.keys(translated).length &&
    Object.entries(branches).every(
      ([key, child]) => Object.hasOwn(translated, key) && matchesSource(translated[key], child),
    )
  );
}

function readLocale(value: unknown, supportedLocales: readonly string[]): string | undefined {
  if (typeof value !== "string") return;
  try {
    const locale = new Intl.Locale(value);
    if (
      locale.baseName === locale.toString() &&
      locale.language !== "en" &&
      !supportedLocales.includes(locale.baseName)
    ) {
      return locale.baseName;
    }
  } catch {
    return;
  }
}

export function parseCustomLanguage(
  text: string,
  sources: LanguageSources,
  supportedLocales: readonly string[],
  surface: Surface,
): CustomLanguage | undefined {
  const file: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!isRecord(file) || typeof file.name !== "string") return;
  const locale = readLocale(file.locale, supportedLocales);
  const name = file.name.trim();
  if (!locale || !name || name.length > 80) return;

  const primary = surface === "web" ? "messages" : "mobileMessages";
  const companion = surface === "web" ? "mobileMessages" : "messages";
  const input = {
    messages: file.messages,
    mobileMessages: file.mobileMessages ?? (surface === "mobile" ? file.messages : undefined),
    desktopMessages: file.desktopMessages,
  };
  if (!isRecord(input[primary])) return;
  const markers = isRecord(file.needsTranslation) ? file.needsTranslation : {};
  const archived = isRecord(file.review) ? file.review : {};
  const review: ReviewCatalogs = {};
  const catalogs = { messages: {}, mobileMessages: {}, desktopMessages: {} } satisfies Record<
    CatalogKey,
    Catalog
  >;

  for (const key of languageCatalogKeys) {
    const source = sources[key];
    const marker = markers[key];
    const unfinished = new Set(Array.isArray(marker) ? marker : []);
    const previousReview = archived[key];
    const outdated: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(isRecord(previousReview) ? previousReview : {})) {
      if (isMessageId(id)) outdated[id] = value;
    }
    const entries = input[key];
    const accepted: Catalog = {};
    for (const [id, value] of Object.entries(isRecord(entries) ? entries : {})) {
      if (!isMessageId(id)) continue;
      if (!Object.hasOwn(source, id)) {
        if (!unfinished.has(id)) outdated[id] = value;
      } else if (
        matchesSource(value, source[id]) &&
        !(unfinished.has(id) && sameMessage(value, source[id]))
      ) {
        accepted[id] = value as Translation;
        delete outdated[id];
      }
    }
    catalogs[key] = accepted;
    if (Object.keys(outdated).length) review[key] = outdated;
  }
  if (
    !languageCatalogKeys.some((key) => Object.keys(catalogs[key]).length) &&
    !Array.isArray(markers[primary])
  )
    return;

  const desktopMessages = catalogs.desktopMessages as Record<string, string>;
  if (JSON.stringify(desktopMessages).length > 128 * 1024) return;
  const language = {
    locale,
    name,
    messages: catalogs[primary],
    companionMessages: catalogs[companion],
    desktopMessages,
    review,
    total: Object.keys(sources[primary]).length,
  };
  return { ...language, coverage: summarizeLanguage(language, undefined, sources, surface) };
}

function isMessageId(id: string): boolean {
  return /^[a-f0-9]{16}$/.test(id);
}

function sameMessage(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, i) => sameMessage(value, right[i]));
  }
  return (
    isRecord(left) &&
    isRecord(right) &&
    Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every(
      (key) => Object.hasOwn(right, key) && sameMessage(left[key], right[key]),
    )
  );
}

function getCatalogs(
  language: CustomLanguage | undefined,
  surface: Surface,
): Record<CatalogKey, Catalog> {
  return {
    messages: (surface === "web" ? language?.messages : language?.companionMessages) ?? {},
    mobileMessages: (surface === "mobile" ? language?.messages : language?.companionMessages) ?? {},
    desktopMessages: language?.desktopMessages ?? {},
  };
}

export function summarizeLanguage(
  language: CustomLanguage,
  previous: CustomLanguage | undefined,
  sources: LanguageSources,
  surface: Surface,
): LanguageCoverage {
  const next = getCatalogs(language, surface);
  const old = getCatalogs(previous, surface);
  const summary = (key: CatalogKey) => {
    const ids = Object.keys(sources[key]);
    return {
      missing: ids.filter((id) => !Object.hasOwn(next[key], id)).length,
      added: ids.filter((id) => Object.hasOwn(next[key], id) && !Object.hasOwn(old[key], id))
        .length,
      updated: ids.filter(
        (id) =>
          Object.hasOwn(next[key], id) &&
          Object.hasOwn(old[key], id) &&
          !sameMessage(next[key][id], old[key][id]),
      ).length,
      removed: ids.filter((id) => !Object.hasOwn(next[key], id) && Object.hasOwn(old[key], id))
        .length,
      review: new Set([
        ...Object.keys(language.review?.[key] ?? {}),
        ...Object.keys(next[key]).filter((id) => !Object.hasOwn(sources[key], id)),
      ]).size,
    };
  };
  return {
    messages: summary("messages"),
    mobileMessages: summary("mobileMessages"),
    desktopMessages: summary("desktopMessages"),
  };
}

export function makeLanguageUpdate(
  language: CustomLanguage,
  sources: LanguageSources,
  surface: Surface,
) {
  const current = getCatalogs(language, surface);
  const catalogs = {} as Record<CatalogKey, Record<string, unknown>>;
  const needsTranslation = {} as Record<CatalogKey, string[]>;
  const review: ReviewCatalogs = {};
  for (const key of languageCatalogKeys) {
    const source = sources[key];
    const outdated = { ...language.review?.[key] };
    const translations: Catalog = {};
    for (const [id, value] of Object.entries(current[key])) {
      if (Object.hasOwn(source, id)) translations[id] = value;
      else outdated[id] = value;
    }
    const missing = Object.keys(source).filter((id) => !Object.hasOwn(translations, id));
    catalogs[key] = {
      ...Object.fromEntries(missing.map((id) => [id, source[id]])),
      ...translations,
    };
    needsTranslation[key] = missing;
    if (Object.keys(outdated).length) review[key] = outdated;
  }
  return { locale: language.locale, name: language.name, ...catalogs, needsTranslation, review };
}
