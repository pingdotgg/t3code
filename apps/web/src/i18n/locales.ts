import { resolveLocale, SYSTEM_LANGUAGE } from "@t3tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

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
  const chosenLocale = language === catalogLocale && !keepEnglishRegion ? language : undefined;
  const formattingLocale = language === SYSTEM_LANGUAGE ? regionalLocale : chosenLocale;
  return { catalogLocale, formattingLocale };
}
