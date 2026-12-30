export const SYSTEM_LANGUAGE = "system";

// Menus show `native` so a user can find theirs from any UI language.
const LANGUAGE_NAMES: Readonly<
  Record<string, { readonly native: string; readonly english: string }>
> = {
  en: { native: "English", english: "English" },
  de: { native: "Deutsch", english: "German" },
  es: { native: "Español", english: "Spanish" },
  fr: { native: "Français", english: "French" },
  ja: { native: "日本語", english: "Japanese" },
  ko: { native: "한국어", english: "Korean" },
  pl: { native: "Polski", english: "Polish" },
  "pt-BR": { native: "Português (Brasil)", english: "Portuguese (Brazil)" },
  ru: { native: "Русский", english: "Russian" },
  sv: { native: "Svenska", english: "Swedish" },
  zh: { native: "中文（简体）", english: "Chinese (Simplified)" },
};

export function nativeLanguageName(locale: string): string {
  return LANGUAGE_NAMES[locale]?.native ?? locale;
}

/** Names that find the Language setting in settings search: each language's own and its English one. */
export function languageSearchTerms(locales: ReadonlyArray<string>): ReadonlyArray<string> {
  return locales.flatMap((locale) => {
    const names = LANGUAGE_NAMES[locale];
    return names ? [names.native, names.english] : [locale];
  });
}

// Our `zh` is Simplified, so Traditional tags only match an exact locale.
const TRADITIONAL_CHINESE = /^zh-(hant|tw|hk|mo)\b/;

function matchSupportedLocale(tag: string, supported: ReadonlyArray<string>): string | undefined {
  const normalized = tag.trim().toLowerCase().replaceAll("_", "-");
  const language = normalized.split("-")[0];
  // BCP 47 extensions (`-u-nu-latn`, `-x-…`) start at a single-character subtag.
  const base = normalized.split(/-[0-9a-z](?=-|$)/)[0];
  const exact = supported.find((locale) => {
    const candidate = locale.toLowerCase();
    return candidate === normalized || candidate === base;
  });
  if (exact || TRADITIONAL_CHINESE.test(normalized)) return exact;
  return supported.find((locale) => locale.toLowerCase() === language);
}

/** Saved setting to active locale; "system" and unknown values follow the host's languages. */
export function resolveLocale(
  language: string,
  systemLocales: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
  fallback: string,
): string {
  return resolveLocaleSelection(language, systemLocales, supported, fallback).catalogLocale;
}

const REGION_SUBTAG = /^[a-z]{2,3}(?:-[a-z]{4})?-([a-z]{2}|\d{3})(?=-|$)/i;

/**
 * Pair the app's language with the device's region (`en` + `fi-FI` = `en-FI`) so words follow the
 * app language while numeric dates and times keep the region's order. Locales that already carry
 * a region are kept, and Chinese keeps its script, which a Taiwan/Hong Kong/Macau region would flip.
 */
function withSystemRegion(locale: string, systemLocales: ReadonlyArray<string>): string {
  if (REGION_SUBTAG.test(locale) || locale.toLowerCase().startsWith("zh")) return locale;
  for (const tag of systemLocales) {
    const region = REGION_SUBTAG.exec(tag.trim().replaceAll("_", "-"))?.[1];
    if (region) return `${locale}-${region.toUpperCase()}`;
  }
  return locale;
}

/** Keep the matching system tag for regional formats while loading a supported catalog. */
export function resolveLocaleSelection(
  language: string,
  systemLocales: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
  fallback: string,
): { readonly catalogLocale: string; readonly formattingLocale: string } {
  if (supported.includes(language)) {
    return { catalogLocale: language, formattingLocale: withSystemRegion(language, systemLocales) };
  }
  for (const tag of systemLocales) {
    const match = matchSupportedLocale(tag, supported);
    if (match) return { catalogLocale: match, formattingLocale: tag.trim().replaceAll("_", "-") };
  }
  return { catalogLocale: fallback, formattingLocale: withSystemRegion(fallback, systemLocales) };
}
