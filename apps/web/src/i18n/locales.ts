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
  const { catalogLocale, formattingLocale } = resolveLocaleSelection(
    language,
    hostLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  // Undefined formats with the host locale, whose region can differ from its language tags:
  // "system" that matched a host language, and English on an English host.
  const usesHostLocale =
    language === catalogLocale
      ? language === DEFAULT_LOCALE && /^en(?:[-_]|$)/i.test(hostLocales[0] ?? "")
      : hostLocales.some((tag) => tag.trim().replaceAll("_", "-") === formattingLocale);
  return { catalogLocale, formattingLocale: usesHostLocale ? undefined : formattingLocale };
}
