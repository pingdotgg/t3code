import type { Link, Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { SCRIPT_PUNCTUATION } from "./markdownLinks.ts";
import {
  isBareLink,
  remarkEndAutolinksAtScriptPunctuation,
} from "./markdownScriptPunctuationAutolinks.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";

// md4c, which the mobile apps render with, autolinks a narrower set of bare URLs than GFM (ASCII
// only, a fixed character set per part) and ends some elsewhere, but links `<url>` as written. So
// mobile writes every bare URL GFM links as `<url>`, and each links and ends where it does on web.

const autolinkParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkKeepWindowsProsePaths)
  .use(remarkEndAutolinksAtScriptPunctuation);

/** Ending URLs at CJK punctuation rewrites the tree, so such text needs `markdownWithNativeAutolinks`' own parse. */
export const needsOwnAutolinkParse = (markdown: string): boolean =>
  SCRIPT_PUNCTUATION.test(markdown);

// md4c's `$` math rule: a run of one or two `$` opens after a line start, whitespace or punctuation
// and closes, with the same run length, before a line end, whitespace or punctuation.
// Pairing runs in one pass keeps text with many unclosed `$` linear, unlike a lazy regex.
const MATH_TOKEN = /\\[([]|(?<![\\$])\${1,2}(?!\$)/gu;
const AFTER_BOUNDARY = /(?<![^\s\p{P}\p{S}])/uy;
const BEFORE_BOUNDARY = /(?![^\s\p{P}\p{S}])/uy;

const atBoundary = (boundary: RegExp, text: string, index: number): boolean => {
  boundary.lastIndex = index;
  return boundary.test(text);
};

/** Where the formula opened before `from` ends, or -1; a doubled backslash escapes the closer. */
function bracketMathEnd(text: string, from: number, closer: string): number {
  for (let at = text.indexOf("\\", from); at >= 0; at = text.indexOf("\\", at + 2))
    if (text[at + 1] === closer) return at + 2;
  return -1;
}

/** Where md4c may read math in `text`, a block's source; an unclosed `\(` or `\[` runs to its end. */
export function nativeMathRanges(text: string): Array<readonly [start: number, end: number]> {
  const ranges: Array<readonly [number, number]> = [];
  const opened = [-1, -1, -1];
  const unclosed = new Set<string>();
  MATH_TOKEN.lastIndex = 0;
  for (let token = MATH_TOKEN.exec(text); token; token = MATH_TOKEN.exec(text)) {
    const { index } = token;
    const length = token[0].length;
    if (token[0][0] === "\\") {
      const closer = token[0][1] === "(" ? ")" : "]";
      if (unclosed.has(closer)) continue;
      const end = bracketMathEnd(text, MATH_TOKEN.lastIndex, closer);
      ranges.push([index, end < 0 ? text.length : end]);
      if (end < 0) {
        unclosed.add(closer);
        continue;
      }
      MATH_TOKEN.lastIndex = end;
      opened.fill(-1);
    } else if (opened[length]! >= 0 && atBoundary(BEFORE_BOUNDARY, text, index + length)) {
      ranges.push([opened[length]!, index + length]);
      opened.fill(-1);
    } else if (atBoundary(AFTER_BOUNDARY, text, index)) opened[length] = index;
  }
  return ranges;
}

/** md4c may read math in this block when math rendering is on, and a URL inside math is not a link. */
export function mayHoldNativeMath(node: Root | RootContent, source: string): boolean {
  return (
    (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") &&
    nativeMathRanges(source.slice(node.position?.start.offset, node.position?.end.offset)).length >
      0
  );
}

// `<img src="https://…` is an HTML attribute still streaming in, which brackets would break.
function inUnfinishedHtmlTag(source: string, start: number): boolean {
  const tag = source.lastIndexOf("<", start - 1);
  return tag >= 0 && /^<[a-z][^<>]*=["']?$/i.test(source.slice(tag, start));
}

/**
 * Whether a URL in `later` may be such an attribute of a tag that `earlier`, a block before it,
 * leaves open. Text prepared in blocks then has to be rewritten whole.
 */
export const mayShareUnfinishedHtmlTag = {
  earlier: (block: string): boolean => /<[a-z][^<>]*$/i.test(block),
  later: (block: string): boolean => /^[^<>]*=["']?https?:\/\//i.test(block),
};

/** The `<url>` edit for a bare `http(s)` URL GFM linked, given the node after it, or null. */
export function nativeAutolinkEdit(
  link: Link,
  next: RootContent | undefined,
  source: string,
): { start: number; end: number; content: string } | null {
  const label = link.children.length === 1 ? link.children[0] : undefined;
  const start = link.position?.start.offset;
  const end = link.position?.end.offset;
  if (
    label?.type !== "text" ||
    label.value !== link.url ||
    !/^https?:\/\/[^\s<>\\]+$/i.test(link.url) ||
    start === undefined ||
    end === undefined ||
    !isBareLink(link, source) ||
    inUnfinishedHtmlTag(source, start)
  )
    return null;
  // Web keeps the `_` and `~` GFM drops from a URL's end (remarkKeepAutolinkSuffixes).
  const suffix = next?.type === "text" ? (/^[_~]+/.exec(next.value)?.[0] ?? "") : "";
  const to = source.startsWith(suffix, end) ? end + suffix.length : end;
  return { start, end: to, content: `<${source.slice(start, to)}>` };
}

interface NativeAutolinkEdit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

const HTTP_SCHEME = /https?:\/\//i;

/** The parsed `source` and its `<url>` edits, in document order. */
function nativeAutolinkEdits(source: string) {
  const edits: NativeAutolinkEdit[] = [];
  const visit = (node: Root | RootContent) => {
    if (mayHoldNativeMath(node, source)) return;
    if (node.type === "link" || node.type === "linkReference" || !("children" in node)) return;
    node.children.forEach((child, index) => {
      const edit =
        child.type === "link" ? nativeAutolinkEdit(child, node.children[index + 1], source) : null;
      if (edit) edits.push(edit);
      else visit(child);
    });
  };
  const tree = autolinkParser.runSync(autolinkParser.parse(source), source);
  visit(tree);
  return { tree, edits };
}

/** `source` up to `end` with the edits that start before it applied. */
function withEdits(source: string, edits: readonly NativeAutolinkEdit[], end = source.length) {
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start >= end) break;
    parts.push(source.slice(cursor, edit.start), edit.content);
    cursor = edit.end;
  }
  return parts.join("") + source.slice(cursor, end);
}

/** Writes each bare `http(s)` URL GFM links as `<url>` (see above), parsing the whole document. */
function wholeNativeAutolinks(markdown: string): string {
  if (!HTTP_SCHEME.test(markdown)) return markdown;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const { edits } = nativeAutolinkEdits(source);
  return edits.length === 0 ? markdown : bom + withEdits(source, edits);
}

/**
 * Where the text after the last top-level paragraph or heading a blank line ended starts, or 0.
 * Text appended there cannot change the output before it, except by closing an HTML tag left
 * open, which `inUnfinishedHtmlTag` looks back across blocks for.
 */
function settledEnd(tree: Root, source: string): number {
  for (let index = tree.children.length - 1; index >= 0; index--) {
    const node = tree.children[index]!;
    const end = node.position?.end.offset;
    if (node.type !== "paragraph" && node.type !== "heading") continue;
    if (end === undefined || !source.startsWith("\n\n", end)) continue;
    return source.lastIndexOf("<", end) > source.lastIndexOf(">", end) ? 0 : end + 2;
  }
  return 0;
}

// Definitions (`]:`) link text on either side of them; CR, a BOM and script punctuation change
// where blocks, offsets and URLs end. Such replies are rewritten whole.
const UNSETTLED = /\]:|[\r\uFEFF]/;
// Replies streaming side by side, and the messages prewarmed between their deltas, each keep one.
const MAX_SETTLED_DOCUMENTS = 8;

interface Settled {
  readonly source: string;
  readonly output: string;
}

/**
 * Writes each bare `http(s)` URL GFM links as `<url>` (see above), as one parse of the whole
 * document would. Each rewriter keeps the output of its latest documents up to their last settled
 * block, so a reply that grows by appending parses only the text after it. Other input is parsed
 * whole.
 */
export function createNativeAutolinker(): (markdown: string) => string {
  const documents: Settled[] = [];
  return (markdown) => {
    if (!HTTP_SCHEME.test(markdown)) return markdown;
    if (UNSETTLED.test(markdown) || needsOwnAutolinkParse(markdown))
      return wholeNativeAutolinks(markdown);
    let index = -1;
    documents.forEach((document, at) => {
      const longer = document.source.length > (documents[index]?.source.length ?? -1);
      if (longer && markdown.startsWith(document.source)) index = at;
    });
    const base = documents[index] ?? { source: "", output: "" };
    const tail = markdown.slice(base.source.length);
    if (!HTTP_SCHEME.test(tail)) return base.output + tail;
    const { tree, edits } = nativeAutolinkEdits(tail);
    const end = settledEnd(tree, tail);
    if (end > 0) {
      if (index >= 0) documents.splice(index, 1);
      else if (documents.length >= MAX_SETTLED_DOCUMENTS) documents.pop();
      documents.unshift({
        source: base.source + tail.slice(0, end),
        output: base.output + withEdits(tail, edits, end),
      });
    }
    return base.output + withEdits(tail, edits);
  };
}

/** Shared by every caller; streaming replies are the ones that reuse its settled output. */
export const markdownWithNativeAutolinks = createNativeAutolinker();
