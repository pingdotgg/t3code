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

// Apple writes a region set apart from the language as `en_US@rg=czzzzz`, BCP 47 as `-u-rg-czzzzz`.
const REGION_OVERRIDE = /(?:[@;]rg=|-rg-)([a-z]{2}|\d{3})zzzz(?![a-z0-9])/i;

/**
 * `language` with the region and `-u-` preferences (such as the clock) of `regionTag`, so dates and
 * numbers follow the device while words stay in `language`: "en" with "cs-CZ-u-hc-h23" is
 * "en-CZ-u-hc-h23". `regionTag` is a BCP 47 tag or a platform identifier such as "en_US@rg=czzzzz".
 */
export function localeWithRegion(language: string, regionTag: string | undefined): string {
  const identifier = regionTag?.trim();
  if (!identifier) return language;
  const tag = (identifier.split("@")[0] ?? "").replaceAll("_", "-");
  const extensionStart = tag.search(/-u(?=-)/i);
  const extension = extensionStart < 0 ? "" : tag.slice(extensionStart);
  const base = extensionStart < 0 ? tag : tag.slice(0, extensionStart);
  const [tagLanguage, ...subtags] = base.split("-");
  // A catalog that names its own region keeps it, and a TW, HK or MO region would make `zh` Traditional.
  if (language.includes("-") || language === "zh") return `${language}${extension}`;
  const override = REGION_OVERRIDE.exec(identifier)?.[1];
  if (!override && tagLanguage?.toLowerCase() === language.toLowerCase()) return tag;
  const region = override ?? subtags.find((subtag) => /^(?:[a-z]{2}|\d{3})$/i.test(subtag));
  return region ? `${language}-${region.toUpperCase()}${extension}` : `${language}${extension}`;
}

/** The catalog to load, and that language with the device's region for dates and numbers. */
export function resolveLocaleSelection(
  language: string,
  systemLocales: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
  fallback: string,
  // The device's regional locale where it is not the first system language, as on desktop.
  regionLocale: string | undefined = systemLocales[0],
): { readonly catalogLocale: string; readonly formattingLocale: string } {
  const catalogLocale = supported.includes(language)
    ? language
    : (systemLocales
        .map((tag) => matchSupportedLocale(tag, supported))
        .find((match) => match !== undefined) ?? fallback);
  return { catalogLocale, formattingLocale: localeWithRegion(catalogLocale, regionLocale) };
}
