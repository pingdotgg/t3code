// apps/mobile's src/lib/highlights.ts, reduced to the tokenizer the review diff uses.
import { T3Highlights } from "app-t3highlights";

import { highlightLanguageId } from "./highlightLanguage.ts";
import { HIGHLIGHTS_THEME_STYLES } from "./highlights.generated.ts";

export type HighlightScheme = "light" | "dark";

export interface HighlightedToken {
  readonly content: string;
  readonly color: string | null;
  readonly fontStyle: number | null;
}

const LINE_END = 0xffffffff;
// Longer lines stay one plain token so a minified line does not become
// thousands of native text runs.
const MAX_HIGHLIGHTED_LINE_LENGTH = 1_000;

// @pierre/highlights compiled to native code (Modules/T3Highlights). Android has no lexer,
// so code there renders as plain text.
let nativeHighlights: T3Highlights | null | undefined;
function highlighter(): T3Highlights | null {
  if (nativeHighlights === undefined) {
    try {
      nativeHighlights = new T3Highlights();
    } catch {
      nativeHighlights = null;
    }
  }
  return nativeHighlights;
}

export interface TokenizedCode {
  /** Retained UTF-16 source, compact native records, and line indexes. */
  readonly byteLength: number;
  readonly lineCount: number;
  readonly highlightLine: (
    index: number,
    scheme: HighlightScheme,
  ) => ReadonlyArray<HighlightedToken> | undefined;
}

/** Keep native records compact; expand only lines a client will display. */
export function tokenizeCode(code: string, language: string): TokenizedCode {
  const id = highlightLanguageId(language);
  const buffer = id === 0 ? null : (highlighter()?.tokenize(code, id) ?? null);
  const records = buffer ? new Uint32Array(buffer) : null;
  const offsets = [0];
  if (records) {
    for (let record = 0; record < records.length; record += 2) {
      if (records[record + 1] === LINE_END) offsets.push(record + 2);
    }
  } else {
    for (let at = code.indexOf("\n"); at !== -1; at = code.indexOf("\n", at + 1))
      offsets.push(at + 1);
  }
  const lineStarts = Uint32Array.from(offsets);
  return {
    byteLength: code.length * 2 + (records?.byteLength ?? 0) + lineStarts.byteLength,
    lineCount: lineStarts.length,
    highlightLine(index, scheme) {
      if (index < 0 || index >= lineStarts.length) return undefined;
      const first = lineStarts[index]!;
      const next = lineStarts[index + 1];
      if (!records) {
        const end = next === undefined ? code.length : next - (code[next - 2] === "\r" ? 2 : 1);
        const content = code.slice(first, end);
        return content ? [{ content, color: null, fontStyle: null }] : [];
      }
      let start = first === 0 ? 0 : records[first - 2]!;
      const last = next === undefined ? records.length : next - 2;
      const end = last === first ? start : records[last - 2]!;
      if (end - start > MAX_HIGHLIGHTED_LINE_LENGTH) {
        return [{ content: code.slice(start, end), color: null, fontStyle: null }];
      }
      const styles = HIGHLIGHTS_THEME_STYLES[scheme];
      const line: HighlightedToken[] = [];
      for (let at = first; at < last; at += 2) {
        const tokenEnd = records[at]!;
        if (tokenEnd <= start) continue;
        const [color, fontStyle] = styles[records[at + 1]!] ?? styles[0]!;
        line.push({ content: code.slice(start, tokenEnd), color, fontStyle });
        start = tokenEnd;
      }
      return line;
    },
  };
}
