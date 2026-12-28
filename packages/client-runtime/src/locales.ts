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

/** Keep the matching system tag for regional formats while loading a supported catalog. */
export function resolveLocaleSelection(
  language: string,
  systemLocales: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
  fallback: string,
): { readonly catalogLocale: string; readonly formattingLocale: string } {
  if (supported.includes(language)) return { catalogLocale: language, formattingLocale: language };
  for (const tag of systemLocales) {
    const match = matchSupportedLocale(tag, supported);
    if (match) return { catalogLocale: match, formattingLocale: tag.trim().replaceAll("_", "-") };
  }
  return { catalogLocale: fallback, formattingLocale: fallback };
}

/**
 * `language` with the region, clock and digits of `regionalLocale`, for formats that contain
 * words: English on a German computer is `en-DE`. A regional locale in that language is kept.
 */
export function localeWithRegion(language: string, regionalLocale: string): string {
  const regional = new Intl.Locale(regionalLocale);
  if (regional.language === new Intl.Locale(language).language) return regionalLocale;
  const { region } = regional.maximize();
  const { hourCycle } = regional;
  const locale = new Intl.Locale(language, {
    ...(region ? { region } : {}),
    ...(hourCycle ? { hourCycle } : {}),
  });
  // en-EG writes Latin digits where ar-EG writes Arabic ones; the digits belong to the region.
  const { numberingSystem } = new Intl.NumberFormat(regionalLocale).resolvedOptions();
  return new Intl.NumberFormat(locale).resolvedOptions().numberingSystem === numberingSystem
    ? locale.toString()
    : new Intl.Locale(locale, { numberingSystem }).toString();
}
