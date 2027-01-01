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

/** An OS locale identifier (`en_US@rg=czzzzz`) as the BCP 47 tag Intl accepts (`en-CZ`). */
export function toSystemLocaleTag(identifier: string, hourCycle?: "h12" | "h23"): string {
  const [base = "", keywords = ""] = identifier.trim().split("@");
  const languageTag = base.replace(/_/g, "-");
  // Intl ignores rg extensions, so Apple's region override must replace the region subtag.
  const region = /(?:^|;)rg=([a-z]{2}|\d{3})zzzz(?:;|$)/i.exec(keywords)?.[1]?.toUpperCase();
  try {
    return new Intl.Locale(languageTag, {
      ...(region ? { region } : {}),
      ...(hourCycle ? { hourCycle } : {}),
    }).toString();
  } catch {
    return languageTag;
  }
}

// Intl knows a language only in some regions, and formats `en-BR` like the US. These name regions it
// knows that write the same numbers and date order, so words stay in the language.
const STAND_IN_REGIONS: Readonly<Record<string, Readonly<Record<string, ReadonlyArray<string>>>>> =
  {
    en: {
      "1,234,567.5 day first": ["GB"],
      "1.234.567,5 day first": ["AT"],
      // Phones with older locale data have no `en-CZ`.
      "1 234 567,5 day first": ["CZ", "FI"],
      "12,34,567.5 day first": ["IN"],
      "1,234,567.5 year first": ["CA"],
      "1 234 567,5 year first": ["SE"],
    },
    es: { "1,234,567.5 day first": ["MX"] },
  };

const hasLocaleData = (tag: string) => new Intl.NumberFormat(tag).resolvedOptions().locale === tag;

function standInLocale(
  language: string,
  region: string,
  hourCycle: Intl.LocaleOptions["hourCycle"],
) {
  const standIns = STAND_IN_REGIONS[language];
  if (!standIns || region === "US" || hasLocaleData(`${language}-${region}`)) return undefined;
  const local = `${new Intl.Locale(`und-${region}`).maximize().language}-${region}`;
  const comparable = `${local}-u-ca-gregory-nu-latn`;
  const number = new Intl.NumberFormat(comparable).format(1_234_567.5).replace(/\s/g, " ");
  const date = new Intl.DateTimeFormat(comparable, { timeZone: "UTC" }).format(
    Date.UTC(2027, 0, 23),
  );
  const first = /\d+/.exec(date)?.[0];
  const order = first === "23" ? "day" : first === "2027" ? "year" : "month";
  const standIn = standIns[`${number} ${order} first`]
    ?.map((known) => `${language}-${known}`)
    .find(hasLocaleData);
  if (!standIn) return undefined;
  const cycle =
    hourCycle ?? new Intl.DateTimeFormat(local, { hour: "numeric" }).resolvedOptions().hourCycle;
  return new Intl.Locale(standIn, cycle ? { hourCycle: cycle } : {}).toString();
}

/** A chosen language with the OS region and hour cycle: English on a Czech device is `en-CZ`. */
export function withSystemRegion(
  language: string,
  regionalLocale: string | null | undefined,
): string {
  if (!regionalLocale) return language;
  try {
    const { region, hourCycle } = new Intl.Locale(toSystemLocaleTag(regionalLocale));
    // A Taiwan, Hong Kong or Macau region would switch our Simplified `zh` to Traditional.
    const keepsRegion = language === "zh" || new Intl.Locale(language).region !== undefined;
    const standIn = region && !keepsRegion && standInLocale(language, region, hourCycle);
    if (standIn) return standIn;
    return new Intl.Locale(language, {
      ...(region && !keepsRegion ? { region } : {}),
      ...(hourCycle ? { hourCycle } : {}),
    }).toString();
  } catch {
    return language;
  }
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

/** Keep the device's regional formats while loading a supported catalog. */
export function resolveLocaleSelection(
  language: string,
  systemLocales: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
  fallback: string,
  regionalLocale?: string,
): { readonly catalogLocale: string; readonly formattingLocale: string } {
  if (supported.includes(language)) {
    return {
      catalogLocale: language,
      formattingLocale: withSystemRegion(language, regionalLocale),
    };
  }
  for (const tag of systemLocales) {
    const match = matchSupportedLocale(tag, supported);
    if (match) return { catalogLocale: match, formattingLocale: toSystemLocaleTag(tag) };
  }
  return { catalogLocale: fallback, formattingLocale: fallback };
}
