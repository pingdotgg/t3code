import "@t3tools/client-runtime/highlighting-extensions";
import { getSharedHighlighter, type DiffsHighlighter, type HighlighterTypes } from "@pierre/diffs";

import { DIFF_THEME_NAMES } from "./diffRendering";

/**
 * Highlights' hand-written WASM lexers tokenize large files 10-40x faster than
 * Shiki and never backtrack like Shiki's JS regex engine. Only one highlighter
 * type can be active per thread, so every creation site must pass this value.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = "highlights";

// Highlights bundles all lexers and falls back to plain text for unknown names.
// One promise lets every code block share the same Suspense boundary work.
let highlighterPromise: Promise<DiffsHighlighter> | undefined;

export function getSyntaxHighlighterPromise(): Promise<DiffsHighlighter> {
  return (highlighterPromise ??= getSharedHighlighter({
    themes: Object.values(DIFF_THEME_NAMES),
    langs: [],
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
  }).catch((error) => {
    highlighterPromise = undefined;
    throw error;
  }));
}
