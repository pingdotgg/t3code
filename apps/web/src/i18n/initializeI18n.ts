import { initializeGT } from "gt-react";

import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  // Optional: a catalog that fails to load keeps the language on screen instead of reloading.
  const module: { default: unknown } = await loadOptionalChunk(
    () => import(`./translations/${locale}.json`),
  );
  return module.default;
}

// Sets up GT's singletons when an entry point imports this module, first: `mSource` and `m()`
// throw before that. `<I18nProvider>` names the locale and GT loads its catalog.
initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations,
});
