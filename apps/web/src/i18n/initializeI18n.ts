import { initializeGTSPA } from "gt-react";

import { getCustomLanguages } from "./customLanguages";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

const registeredLocales = new Set(SUPPORTED_LOCALES);

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  const custom = getCustomLanguages().find((language) => language.locale === locale);
  if (custom) return custom.messages;
  if (!SUPPORTED_LOCALES.includes(locale)) return {};
  const module: { default: unknown } = await import(`./translations/${locale}.json`);
  return module.default;
}

/** Sets up GT's singletons. `onLocaleRequest` receives GT's own locale changes. */
export function initializeI18n(onLocaleRequest: (locale: string) => void): void {
  for (const { locale } of getCustomLanguages()) registeredLocales.add(locale);
  void initializeGTSPA({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...registeredLocales],
    locale: DEFAULT_LOCALE,
    loadTranslations,
    // GT's default drops a catalog from its cache after 60 s; call-time `m()` reads that cache.
    cacheExpiryTime: null,
    _reload: (state) => onLocaleRequest(state.locale),
  });
}
