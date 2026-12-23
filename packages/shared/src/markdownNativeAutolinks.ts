import type { Link, Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import {
  decodeMarkdownString,
  extractMarkdownLinkHrefs,
  hasExternalScheme,
  normalizeMarkdownLinkDestination,
  SCRIPT_PUNCTUATION,
} from "./markdownLinks.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import {
  isBareLink,
  remarkEndAutolinksAtScriptPunctuation,
} from "./markdownScriptPunctuationAutolinks.ts";
import { splitMarkdownBlocks } from "./markdownStreamBlocks.ts";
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

function holdsNativeMath(text: string): boolean {
  const opened = [false, false, false];
  MATH_TOKEN.lastIndex = 0;
  for (let token = MATH_TOKEN.exec(text); token; token = MATH_TOKEN.exec(text)) {
    if (token[0][0] === "\\") return true;
    const length = token[0].length;
    if (opened[length] && atBoundary(BEFORE_BOUNDARY, text, MATH_TOKEN.lastIndex)) return true;
    if (atBoundary(AFTER_BOUNDARY, text, token.index)) opened[length] = true;
  }
  return false;
}

/** md4c may read math in this block when math rendering is on, and a URL inside math is not a link. */
export function mayHoldNativeMath(node: Root | RootContent, source: string): boolean {
  return (
    (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") &&
    holdsNativeMath(source.slice(node.position?.start.offset, node.position?.end.offset))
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

const EMPTY_DESTINATION = /\]\(\s*(?:<>|\))/;
// What md4c links in plain text: `https://`, `www.` and email addresses.
const NATIVE_AUTOLINK_MARK = /(?<=https?|ftp):(?=\/\/)|(?<=www)\.|(?<!\\)@/gi;

/** Whether `label` stops being paragraph text at the start of a block or of a later line. */
const startsBlock = (label: string): boolean =>
  [label, `a\n${label}`].some((source) => {
    const blocks = autolinkParser.parse(source).children;
    return blocks.length !== 1 || blocks[0]!.type !== "paragraph";
  });

function withInertLabels(
  markdown: string,
  opens: (href: string) => boolean,
  math: boolean,
): string {
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  // GFM ends a formula at a URL inside it and md4c does not, so the lookup hides `://`.
  const formulas = math ? markdownMathRanges(source.replaceAll("://", ":__")) : [];
  const inFormula = (offset: number) =>
    formulas.some((formula) => formula.start <= offset && offset < formula.end);
  const edits: NativeAutolinkEdit[] = [];
  const encode = (start: number) =>
    edits.push({ start, end: start + 1, content: `&#${source.charCodeAt(start)};` });
  const encodeAutolinks = (node: RootContent) => {
    if ("children" in node) node.children.forEach(encodeAutolinks);
    const start = node.position?.start.offset;
    if (node.type !== "text" || start === undefined) return;
    const text = source.slice(start, node.position?.end.offset);
    for (const { index } of text.matchAll(NATIVE_AUTOLINK_MARK))
      if (!inFormula(start + index)) encode(start + index);
  };
  const visit = (node: Root | RootContent) => {
    if (node.type !== "link") {
      if ("children" in node) node.children.forEach(visit);
      return;
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    const labelStart = node.children[0]?.position?.start.offset;
    const labelEnd = node.children.at(-1)?.position?.end.offset;
    if (
      start === undefined ||
      end === undefined ||
      labelStart === undefined ||
      labelEnd === undefined ||
      source[start] !== "[" ||
      opens(node.url) ||
      inFormula(start)
    )
      return;
    const label = source.slice(labelStart, labelEnd);
    // Without its link an image would become a media block of its own.
    if (label.includes("![")) return;
    edits.push({ start, end: labelStart, content: "" });
    if (startsBlock(label)) encode(labelStart);
    node.children.forEach(encodeAutolinks);
    // An unescaped "!" would turn the next link into an image.
    if (source[end] === "[" && /(?<!\\)(?:\\\\)*!$/.test(label)) encode(labelEnd - 1);
    edits.push({ start: labelEnd, end, content: "" });
  };
  visit(autolinkParser.parse(source));
  return edits.length === 0 ? markdown : bom + withEdits(source, edits);
}

/**
 * Leaves only the label of each inline link the app cannot open. The native renderers style a
 * link, and announce it to screen readers, before a tap reaches the app.
 */
export function markdownWithInertLinkLabels(
  markdown: string,
  canOpen: (href: string) => boolean,
  math = false,
): string {
  if (!markdown.includes("](")) return markdown;
  const opens = (href: string) => {
    const url = normalizeMarkdownLinkDestination(href);
    return (
      url !== "" &&
      (!hasExternalScheme(url) || /^(?:t3-context|t3-citation|data):/i.test(url) || canOpen(url))
    );
  };
  const hasInertLink = (text: string) =>
    EMPTY_DESTINATION.test(text) ||
    !extractMarkdownLinkHrefs(text).every((href) => opens(decodeMarkdownString(href)));
  if (!hasInertLink(markdown)) return markdown;
  // Only the blocks that hold one are parsed, so a long reply stays cheap while it streams.
  return (splitMarkdownBlocks(markdown) ?? [markdown])
    .map((block) => (hasInertLink(block) ? withInertLabels(block, opens, math) : block))
    .join("");
}
