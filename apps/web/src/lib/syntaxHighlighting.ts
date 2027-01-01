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

/**
 * React's `use` reads a promise marked this way at once. It suspends on any other promise it has
 * not seen before, even a settled one, and then keeps the Suspense fallback up for about 300 ms.
 */
function markFulfilled(promise: Promise<DiffsHighlighter>, value: DiffsHighlighter) {
  return Object.assign(promise, { status: "fulfilled" as const, value });
}

export function getSyntaxHighlighterPromise(language: string): Promise<DiffsHighlighter> {
  const cached = highlighterPromiseCache.get(language);
  if (cached) return cached;

  const loaded = getHighlighterIfLoaded({
    theme: DIFF_THEME_NAMES,
    lang: language as SupportedLanguages,
  });
  if (loaded) {
    const ready = markFulfilled(Promise.resolve(loaded), loaded);
    highlighterPromiseCache.set(language, ready);
    return ready;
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
  promise.then(
    (highlighter) => markFulfilled(promise, highlighter),
    () => undefined,
  );
  return promise;
}
