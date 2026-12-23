import { useMemo } from "react";

import { resolveHighlightLanguage } from "../../lib/highlightLanguage";
import { highlightCode, type HighlightedLines, type HighlightScheme } from "../../lib/highlights";

export function useMarkdownCodeHighlight(input: {
  readonly code: string;
  readonly enabled: boolean;
  readonly language: string | null | undefined;
  readonly theme: HighlightScheme;
}): HighlightedLines | null {
  const { code, enabled, theme } = input;
  const language = input.language?.trim();
  return useMemo(() => {
    if (!enabled || !language) return null;
    const resolved = resolveHighlightLanguage({ language });
    return resolved === "text" ? null : highlightCode(code, resolved, theme);
  }, [code, enabled, language, theme]);
}
