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

function hasRegionData(locale: string): boolean {
  return (
    new Intl.Locale(new Intl.NumberFormat(locale).resolvedOptions().locale).region !== undefined
  );
}

export function resolveWebLocaleSelection(
  language: string,
  browserLocales: ReadonlyArray<string>,
  // Packaged desktop pins `navigator.languages` to en-US; the OS list matches the native menus.
  systemLocales: ReadonlyArray<string> = [],
  region: string = regionLocale,
) {
  const selection = resolveLocaleSelection(
    language,
    systemLocales.length > 0 ? systemLocales : browserLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
    region,
  );
  // ICU has no data for pairs such as en-TR and would format them as en-US, so a browser's
  // "system" keeps the browser's own locale there. Desktop's own locale is the pinned en-US.
  const browserSystem = systemLocales.length === 0 && !SUPPORTED_LOCALES.includes(language);
  return browserSystem && !hasRegionData(selection.formattingLocale)
    ? { ...selection, formattingLocale: region }
    : selection;
}

let activeSelection: ReturnType<typeof resolveWebLocaleSelection> | undefined;

/** Records the selection the language setting resolved to, which `regionalLocale` then answers with. */
export function setActiveLocaleSelection(selection: typeof activeSelection): void {
  activeSelection = selection;
}

/** The formatting locale for `catalogLocale`: the active selection's, else paired with this computer's region. */
export function regionalLocale(catalogLocale: string): string {
  return activeSelection?.catalogLocale === catalogLocale
    ? activeSelection.formattingLocale
    : localeWithRegion(catalogLocale, regionLocale);
}
