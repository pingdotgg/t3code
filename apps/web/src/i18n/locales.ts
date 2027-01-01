import { resolveLocale, withSystemRegion } from "@t3tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

function browserRegion(hostLocale: string): string | undefined {
  // Chromium set to Czech reports a bare `cs`, which stands for `cs-CZ`.
  const host = new Intl.Locale(hostLocale).maximize();
  // Browsers ship as en-US all over the world, so it says nothing about the region.
  return host.baseName === "en-Latn-US" ? undefined : host.toString();
}

export function resolveWebLocaleSelection(
  language: string,
  browserLocales: ReadonlyArray<string>,
  // Packaged desktop pins `navigator.languages` to en-US; the OS list matches the native menus.
  systemLocales: ReadonlyArray<string> = [],
  // Packaged desktop's host locale is en-US too, so the OS region has to come from the bridge.
  desktopLocale?: string,
  hostLocale = "en-US",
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
  const regional = withSystemRegion(language, desktopLocale ?? browserRegion(hostLocale));
  const formattingLocale =
    language === catalogLocale && !(keepEnglishRegion && regional === language)
      ? regional
      : undefined;
  return { catalogLocale, formattingLocale };
}
