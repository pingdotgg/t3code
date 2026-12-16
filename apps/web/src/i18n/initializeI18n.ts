import { initializeGT } from "gt-react";

import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  if (locale !== "zh") return {};
  const module: { default: unknown } = await loadOptionalChunk(
    () => import(`./translations/${locale}.json`),
  );
  return module.default;
}

let initialized = false;

/** Sets up GT's singletons. `<I18nProvider>` renders the locale GT loads. */
export function initializeI18n(): void {
  if (initialized) return;
  initialized = true;
  initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations,
  });
}

initializeI18n();
