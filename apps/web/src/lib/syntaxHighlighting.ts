import "@t3tools/client-runtime/highlighting-extensions";
import {
  getSharedHighlighter,
  type DiffsHighlighter,
  type HighlighterTypes,
  type SupportedLanguages,
} from "@pierre/diffs";

import { DIFF_THEME_NAMES } from "./diffThemeName";
import "./readableSyntaxTheme";
import { registerRendererPreCompactCleanupListener } from "./rendererIdleHeapCompaction";

/**
 * Highlights' hand-written WASM lexers tokenize large files 10-40x faster than
 * Shiki and never backtrack like Shiki's JS regex engine. Only one highlighter
 * type can be active per thread, so every creation site must pass this value.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = "highlights";

const MAX_HIGHLIGHTER_PROMISE_CACHE = 64;
const IDLE_HIGHLIGHTER_PROMISE_CACHE_LIMIT = 32;
const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();

export function readSyntaxHighlighterGeneration(): number {
  return 0;
}

function trimHighlighterPromiseCache(limit: number): void {
  while (highlighterPromiseCache.size > limit) {
    const oldest = highlighterPromiseCache.keys().next().value;
    if (oldest === undefined) break;
    highlighterPromiseCache.delete(oldest);
  }
}

// Keep the shared WASM highlighter warm across idle compaction to avoid grammar re-init stalls
// and blank code flashes; only bound the promise lookup table.
registerRendererPreCompactCleanupListener(() => {
  trimHighlighterPromiseCache(IDLE_HIGHLIGHTER_PROMISE_CACHE_LIMIT);
});

export function getSyntaxHighlighterPromise(
  language: string,
  _generation?: number,
): Promise<DiffsHighlighter> {
  const cached = highlighterPromiseCache.get(language);
  if (cached) {
    highlighterPromiseCache.delete(language);
    highlighterPromiseCache.set(language, cached);
    return cached;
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
  trimHighlighterPromiseCache(MAX_HIGHLIGHTER_PROMISE_CACHE);
  return promise;
}
