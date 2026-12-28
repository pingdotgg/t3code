import { resolveLocale } from "@t3tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

// Dates contain words, so a region in another language keeps the UI's: English in Germany is en-DE.
function regionalFormat(catalogLocale: string, regionalLocale: string): string {
  const regional = new Intl.Locale(regionalLocale);
  if (regional.language === new Intl.Locale(catalogLocale).language) return regionalLocale;
  const { region } = regional.maximize();
  const { hourCycle } = regional;
  return new Intl.Locale(catalogLocale, {
    ...(region ? { region } : {}),
    ...(hourCycle ? { hourCycle } : {}),
  }).toString();
}

export function resolveWebLocaleSelection(
  language: string,
  browserLocales: ReadonlyArray<string>,
  // Packaged desktop pins `navigator.languages` to en-US; the OS list matches the native menus.
  systemLocales: ReadonlyArray<string> = [],
  // The desktop's region. Packaged, the host locale is en-US whatever the computer uses.
  regionalLocale?: string,
) {
  const catalogLocale = resolveLocale(
    language,
    systemLocales.length > 0 ? systemLocales : browserLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  // Undefined formats with the host locale: "system" without a desktop region, and English over a
  // regional English browser.
  const keepEnglishRegion =
    language === DEFAULT_LOCALE && /^en(?:-|$)/i.test(browserLocales[0] ?? "");
  const chosenLocale = keepEnglishRegion ? undefined : language;
  const systemFormat = regionalLocale && regionalFormat(catalogLocale, regionalLocale);
  const formattingLocale = language === catalogLocale ? chosenLocale : systemFormat;
  return { catalogLocale, formattingLocale };
}
