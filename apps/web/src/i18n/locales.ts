import { resolveLocaleSelection } from "@t3tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

export function resolveWebLocaleSelection(
  language: string,
  browserLocales: ReadonlyArray<string>,
  // Packaged desktop pins `navigator.languages` to en-US; the OS list matches the native menus.
  systemLocales: ReadonlyArray<string> = [],
) {
  const hostLocales = systemLocales.length > 0 ? systemLocales : browserLocales;
  const { catalogLocale, formattingLocale: regionalLocale } = resolveLocaleSelection(
    language,
    hostLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  // System fell back to the default catalog: no host tag matched, so the shared resolver paired
  // the default language with the device region (`en-FI`). Pass that on instead of host locale.
  const systemFallback =
    language !== catalogLocale &&
    regionalLocale !== catalogLocale &&
    !hostLocales.some((tag) => tag.trim().replaceAll("_", "-") === regionalLocale);
  // Undefined formats with the host locale: matched "system", and English over a regional English
  // browser. A pinned desktop browser list says nothing about the OS region, so the exception only
  // applies when there is no OS language list.
  const keepEnglishRegion =
    language === DEFAULT_LOCALE &&
    systemLocales.length === 0 &&
    /^en(?:-|$)/i.test(browserLocales[0] ?? "");
  const formattingLocale =
    (language === catalogLocale && !keepEnglishRegion) || systemFallback
      ? regionalLocale
      : undefined;
  return { catalogLocale, formattingLocale };
}
