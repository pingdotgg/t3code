import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { mayContainMath } from "./markdownDisplayMath.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";
import { mayReorderNumbers, POP_DIRECTIONAL_ISOLATE, reorderedNumbers } from "./textDirection.ts";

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
  if (mayReorderNumbers(source.slice(block.position?.start.offset, block.position?.end.offset)))
    visit(block, false);
  return insertions;
}

/** `markdown` with its `numberIsolates`, for a client that has not parsed it yet. */
export function markdownWithNumberIsolates(markdown: string): string {
  // Few messages have such a number, and only they pay for the parse.
  if (!mayReorderNumbers(markdown)) return markdown;
  // The parsers leave one leading BOM out of their offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const root: Root = mayContainMath(source) ? parseMarkdownWithMath(source) : parser.parse(source);
  const parts = [bom];
  let cursor = 0;
  for (const block of root.children) {
    for (const { start, content } of numberIsolates(block, source)) {
      parts.push(source.slice(cursor, start), content);
      cursor = start;
    }
  }
  return parts.join("") + source.slice(cursor);
}

// A pair around a number, or the half left by a selection that cut the number off. An isolate the
// author put around words stays.
const NUMBER = String.raw`[0-9 \u00a0\u202f\u2010\u2011\u2212+()\\.,:TZ-]`;
const ADDED = new RegExp(`\u2066${NUMBER}+\u2069|^${NUMBER}*\u2069|\u2066${NUMBER}*$`, "g");
const ISOLATES = /[\u2066\u2069]/g;

/** Rendered text as the message has it, for matching a selection against its source. */
export function withoutNumberIsolates(text: string): string {
  return text.replace(ADDED, (added) => added.replace(ISOLATES, ""));
}

/** `withoutNumberIsolates` for a range of `text`. */
export function rangeWithoutNumberIsolates(text: string, start: number, end: number) {
  const removed = Array.from(text.matchAll(ADDED), (added) =>
    Array.from(added[0].matchAll(ISOLATES), (isolate) => added.index + isolate.index),
  ).flat();
  const shift = (to: number) => to - removed.filter((index) => index < to).length;
  return { text: withoutNumberIsolates(text), start: shift(start), end: shift(end) };
}
