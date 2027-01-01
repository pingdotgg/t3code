import "@t3tools/client-runtime/highlighting-extensions";
import {
  getHighlighterIfLoaded,
  getSharedHighlighter,
  type DiffsHighlighter,
  type HighlighterTypes,
  type SupportedLanguages,
} from "@pierre/diffs";

import { DIFF_THEME_NAMES } from "./diffRendering";

/**
 * Highlights' hand-written WASM lexers tokenize large files 10-40x faster than
 * Shiki and never backtrack like Shiki's JS regex engine. Only one highlighter
 * type can be active per thread, so every creation site must pass this value.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = "highlights";

const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();

export function getSyntaxHighlighterPromise(language: string): Promise<DiffsHighlighter> {
  const cached = highlighterPromiseCache.get(language);
  if (cached) return cached;

  const loaded = getHighlighterIfLoaded({
    theme: DIFF_THEME_NAMES,
    langs: [language as SupportedLanguages],
  });
  if (loaded) {
    // React's `use` reads a promise marked fulfilled without suspending. An unmarked one shows the
    // Suspense fallback, which React then keeps up for 300 ms.
    const fulfilled = Object.assign(Promise.resolve(loaded), {
      status: "fulfilled" as const,
      value: loaded,
    });
    highlighterPromiseCache.set(language, fulfilled);
    return fulfilled;
  }

  const promise = getSharedHighlighter({
    // Both palettes, so switching appearance never needs a new highlighter.
    themes: Object.values(DIFF_THEME_NAMES),
    langs: [language as SupportedLanguages],
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
  }).catch((error) => {
    if (language === "text") {
      highlighterPromiseCache.delete(language);
      throw error;
    }
    return getSyntaxHighlighterPromise("text");
  });
  highlighterPromiseCache.set(language, promise);
  return promise;
}
