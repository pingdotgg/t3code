import { localeWithRegion, resolveLocaleSelection } from "@t3tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

function readHostSystemLocale(): string | undefined {
  const tag =
    typeof window === "undefined" ? undefined : window.desktopBridge?.getSystemLocale?.()?.trim();
  if (!tag) return undefined;
  try {
    // Reject structurally invalid tags; let ICU fall back for valid tags it lacks data for.
    Intl.DateTimeFormat.supportedLocalesOf([tag]);
    return tag;
  } catch {
    return undefined;
  }
}

/** The OS regional locale on desktop, where Intl's own default is pinned to en-US; else undefined. */
export const hostSystemLocale = readHostSystemLocale();

// The locale whose region formats dates and numbers: the OS one on desktop, else Intl's own.
const regionLocale = hostSystemLocale ?? new Intl.DateTimeFormat().resolvedOptions().locale;

export function resolveWebLocaleSelection(
  language: string,
  browserLocales: ReadonlyArray<string>,
  // Packaged desktop pins `navigator.languages` to en-US; the OS list matches the native menus.
  systemLocales: ReadonlyArray<string> = [],
  region: string = regionLocale,
) {
  return resolveLocaleSelection(
    language,
    systemLocales.length > 0 ? systemLocales : browserLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
    region,
  );
}

/** `catalogLocale` with this computer's region and clock, for formatting dates and numbers. */
export function regionalLocale(catalogLocale: string): string {
  return localeWithRegion(catalogLocale, regionLocale);
}
