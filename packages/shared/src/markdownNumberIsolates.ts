import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { mayContainMath } from "./markdownDisplayMath.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";
import {
  hasRightToLeftLetter,
  POP_DIRECTIONAL_ISOLATE,
  reorderedNumbers,
} from "./textDirection.ts";

const LEFT_TO_RIGHT_ISOLATE = "\u2066";
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);

export interface MarkdownInsertion {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

/**
 * For native text, which has no `dir` attribute: the isolates that keep phone numbers, signed
 * numbers and dates in a block's right-to-left prose as typed, in source order.
 */
export function numberIsolates(block: RootContent, source: string): MarkdownInsertion[] {
  const insertions: MarkdownInsertion[] = [];
  const insert = (at: number, content: string) => insertions.push({ start: at, end: at, content });
  let afterRtl = true;
  // An isolate inside `[label]` or `<url>` would break the reference or the URL.
  const visit = (node: RootContent, fixed: boolean) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "text") {
      const raw = source.slice(start, end);
      const found = reorderedNumbers(raw, afterRtl);
      afterRtl = found.afterRtl;
      if (fixed) return;
      for (const number of found.numbers) {
        // `\-1` shows as `-1`; its backslash has to stay next to the sign.
        const escaped = raw[number.start - 1] === "\\" && raw[number.start - 2] !== "\\";
        insert(start + number.start - (escaped ? 1 : 0), LEFT_TO_RIGHT_ISOLATE);
        insert(start + number.end, POP_DIRECTIONAL_ISOLATE);
      }
      return;
    }
    const startsLine =
      node.type === "paragraph" ||
      node.type === "heading" ||
      node.type === "tableCell" ||
      node.type === "break";
    if (startsLine) afterRtl = true;
    if (!("children" in node)) return;
    const keep =
      fixed || node.type === "linkReference" || (node.type === "link" && source[start] !== "[");
    for (const child of node.children) visit(child, keep);
  };
  if (hasRightToLeftLetter(source.slice(block.position?.start.offset, block.position?.end.offset)))
    visit(block, false);
  return insertions;
}

/** `markdown` with its `numberIsolates`, for a client that has not parsed it yet. */
export function markdownWithNumberIsolates(markdown: string): string {
  // Skips the parse for text with no right-to-left letters or no digits.
  if (!hasRightToLeftLetter(markdown) || !/\d/.test(markdown)) return markdown;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  // This parser reads a formula as text.
  const math = mayContainMath(source) ? markdownMathRanges(source) : [];
  const parts = [bom];
  let cursor = 0;
  for (const block of (parser.parse(source) satisfies Root).children) {
    for (const { start, content } of numberIsolates(block, source)) {
      if (math.some((range) => start > range.start && start < range.end)) continue;
      parts.push(source.slice(cursor, start), content);
      cursor = start;
    }
  }
  return cursor === 0 && parts.length === 1 ? markdown : parts.join("") + source.slice(cursor);
}

/** Rendered text as the message has it, for matching a selection against its source. */
export function withoutNumberIsolates(text: string): string {
  return text.replace(/[\u2066\u2069]/g, "");
}
