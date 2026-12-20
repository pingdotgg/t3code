import "@t3tools/client-runtime/highlighting-extensions";
import {
  getSharedHighlighter,
  type DiffsHighlighter,
  type HighlighterTypes,
  type SupportedLanguages,
} from "@pierre/diffs";

import { DIFF_THEME_NAMES } from "./diffRendering";
import type { HighlightsModule } from "./incrementalHighlighting";

/**
 * Highlights' hand-written WASM lexers tokenize large files 10-40x faster than
 * Shiki and never backtrack like Shiki's JS regex engine. Only one highlighter
 * type can be active per thread, so every creation site must pass this value.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = "highlights";

const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();
let highlightsModulePromise: Promise<HighlightsModule | null> | undefined;

/** Streaming code blocks edit their open line with Highlights' live lexer when it loads. */
export function getHighlightsModulePromise(): Promise<HighlightsModule | null> {
  highlightsModulePromise ??= import("@pierre/highlights").catch(() => null);
  return highlightsModulePromise;
}

export function getSyntaxHighlighterPromise(language: string): Promise<DiffsHighlighter> {
  const cached = highlighterPromiseCache.get(language);
  if (cached) return cached;
  // The Highlights backend imports the same module, so this loads with it.
  if (PREFERRED_HIGHLIGHTER === "highlights") void getHighlightsModulePromise();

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
