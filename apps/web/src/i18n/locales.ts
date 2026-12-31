import { resolveLocale } from "@t3tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

/** `language` with the OS region and hour cycle: English on a Czech computer formats as `en-CZ`. */
function withDesktopRegion(language: string, regionalLocale: string | null): string | undefined {
  // A Taiwan, Hong Kong or Macau region would switch our Simplified `zh` to Traditional.
  if (!regionalLocale || language === "zh") return undefined;
  try {
    const { region, hourCycle } = new Intl.Locale(regionalLocale);
    if (!region || new Intl.Locale(language).region) return undefined;
    return new Intl.Locale(language, { region, ...(hourCycle ? { hourCycle } : {}) }).toString();
  } catch {
    return undefined;
  }
}

export function resolveWebLocaleSelection(
  language: string,
  browserLocales: ReadonlyArray<string>,
  // Packaged desktop pins `navigator.languages` to en-US; the OS list matches the native menus.
  systemLocales: ReadonlyArray<string> = [],
  // Packaged desktop's host locale is en-US too, so the OS region has to come from the bridge.
  regionalLocale: string | null = null,
) {
  const catalogLocale = resolveLocale(
    language,
    systemLocales.length > 0 ? systemLocales : browserLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  // Undefined formats with the host locale: "system", and English over a regional English browser.
  const keepEnglishRegion =
    language === DEFAULT_LOCALE && /^en(?:-|$)/i.test(browserLocales[0] ?? "");
  const formattingLocale =
    language === catalogLocale
      ? (withDesktopRegion(language, regionalLocale) ?? (keepEnglishRegion ? undefined : language))
      : undefined;
  return { catalogLocale, formattingLocale };
}
