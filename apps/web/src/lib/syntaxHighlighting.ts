import "@t3tools/client-runtime/highlighting-extensions";
import {
  getHighlighterIfLoaded,
  getHighlighterType,
  getSharedHighlighter,
  type DiffsHighlighter,
  type HighlighterTypes,
  type SupportedLanguages,
} from "@pierre/diffs";
import { use } from "react";

import { DIFF_THEME_NAMES } from "./diffRendering";

/**
 * Highlights' hand-written WASM lexers tokenize large files 10-40x faster than
 * Shiki and never backtrack like Shiki's JS regex engine. Only one highlighter
 * type can be active per thread, so every creation site must pass this value.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = "highlights";

const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();
let cacheOwner: DiffsHighlighter | undefined;

export function getSyntaxHighlighterPromise(language: string): Promise<DiffsHighlighter> {
  if (cacheOwner?.isDisposed) {
    highlighterPromiseCache.clear();
    cacheOwner = undefined;
  }

  // Highlights bundles every lexer. Only Shiki needs a separate load per language.
  const backend = getHighlighterType() ?? PREFERRED_HIGHLIGHTER;
  const key = backend === "highlights" ? "text" : language;
  const cached = highlighterPromiseCache.get(key);
  if (cached) return cached;

  const promise = getSharedHighlighter({
    // Both palettes, so switching appearance never needs a new highlighter.
    themes: Object.values(DIFF_THEME_NAMES),
    langs: [key as SupportedLanguages],
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
  }).then(
    (highlighter) => {
      cacheOwner = highlighter;
      return highlighter;
    },
    (error) => {
      if (key !== "text") return getSyntaxHighlighterPromise("text");
      highlighterPromiseCache.delete(key);
      throw error;
    },
  );
  highlighterPromiseCache.set(key, promise);
  return promise;
}

export function useSyntaxHighlighter(language: string) {
  // React suspends even on an already resolved promise it hasn't seen before.
  return (
    getHighlighterIfLoaded({ theme: DIFF_THEME_NAMES, lang: language as SupportedLanguages }) ??
    use(getSyntaxHighlighterPromise(language))
  );
}
