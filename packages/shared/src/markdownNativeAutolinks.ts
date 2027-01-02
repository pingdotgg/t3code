import type { Link, Root, RootContent } from "mdast";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import {
  INLINE_CODE_FILE_LINK_REGEX,
  isInlineCodeFileLink,
  SCRIPT_PUNCTUATION,
} from "./markdownLinks.ts";
import { markdownMathRanges, parseMarkdownWithMath } from "./markdownMath.ts";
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

/** Ending URLs at CJK punctuation rewrites the tree, and bold beside it needs spaces, so such text needs `markdownWithNativeAutolinks`' own parse. */
export const needsOwnAutolinkParse = (markdown: string): boolean =>
  SCRIPT_PUNCTUATION.test(markdown) || CJK_DELIMITER.test(markdown);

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

// `*` or `~` between punctuation and a letter, one of them Chinese, Japanese or Korean.
const CJK_DELIMITER = (() => {
  const cjk = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\uFF01-\uFF65]`;
  const mark = String.raw`(?:\*+|~+)`;
  // Never more of the same mark, or a long row of them is scanned again from each one.
  const before = String.raw`(?:(?!\*)[\p{P}\p{S}]\*+|(?!~)[\p{P}\p{S}]~+)`;
  const after = String.raw`(?:\*+(?!\*)|~+(?!~))[\p{P}\p{S}]`;
  const punctuation = String.raw`(?![*~])[\p{P}\p{S}]`;
  const letter = String.raw`[\p{L}\p{N}]`;
  const wide = `(?=${cjk})${punctuation}`;
  return new RegExp(
    [
      `${before}(?=${cjk})`,
      `${cjk}${after}`,
      `${wide}${mark}(?=${letter})`,
      `${letter}${mark}(?=${wide})`,
    ].join("|"),
    "u",
  );
})();
const PUNCTUATION_BEFORE = /(?<=[\p{P}\p{S}])/uy;
const PUNCTUATION_AFTER = /(?=[\p{P}\p{S}])/uy;
const LETTER_BEFORE = /(?<=[^\s\p{P}\p{S}])/uy;
const LETTER_AFTER = /(?=[^\s\p{P}\p{S}])/uy;

const cjkParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkFriendly)
  .use(remarkCjkFriendlyGfmStrikethrough);

function isEscaped(source: string, index: number): boolean {
  let start = index;
  while (source[start - 1] === "\\") start--;
  return (index - start) % 2 === 1;
}

/**
 * Web opens and closes bold, italic and struck text next to CJK punctuation, as in `**注意。**请`.
 * md4c follows plain CommonMark and shows the `**`, so a zero-width space goes between the two.
 */
function markdownWithCjkDelimiters(markdown: string): string {
  if (!CJK_DELIMITER.test(markdown)) return markdown;
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const offsets = new Set<number>();
  // md4c also reads a formula's `$` by its neighbours.
  const formulas = markdownMathRanges(source);
  const add = (offset: number) => {
    if (!formulas.some(({ start, end }) => offset >= start && offset <= end)) offsets.add(offset);
  };
  const visit = (node: Root | RootContent) => {
    // `[text]` and `[text][]` find their address by that text.
    if (node.type === "linkReference" && node.referenceType !== "full") return;
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    const marked = node.type === "strong" || node.type === "emphasis" || node.type === "delete";
    if (marked && from !== undefined && to !== undefined && source[from] !== "_") {
      // md4c judges a whole run such as `***` at once.
      const mark = source[from];
      let opening = from;
      let opened = from;
      let closing = to;
      let closed = to;
      while (source[opening - 1] === mark && !isEscaped(source, opening - 1)) opening--;
      while (source[opened] === mark) opened++;
      while (source[closing - 1] === mark && !isEscaped(source, closing - 1)) closing--;
      while (source[closed] === mark) closed++;
      // A space put in for the mark around this one counts as a letter. `_` cannot open or close beside one.
      if (
        (offsets.has(opening) || atBoundary(LETTER_BEFORE, source, opening)) &&
        atBoundary(PUNCTUATION_AFTER, source, opened) &&
        source[opened] !== "_"
      )
        add(opened);
      if (
        atBoundary(PUNCTUATION_BEFORE, source, closing) &&
        (offsets.has(closed) || atBoundary(LETTER_AFTER, source, closed)) &&
        source[closing - 1] !== "_"
      )
        add(closing);
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(cjkParser.parse(source));
  const edits = [...offsets]
    .sort((left, right) => left - right)
    .map((offset) => ({ start: offset, end: offset, content: "\u200B" }));
  return edits.length === 0 ? markdown : bom + withEdits(source, edits);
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
  const autolink = createAutolinker();
  // URLs first: until it is wrapped, one takes the `。**` after it as its own text.
  return (markdown) => markdownWithCjkDelimiters(autolink(markdown));
}

function createAutolinker(): (markdown: string) => string {
  const documents: Settled[] = [];
  return (markdown) => {
    if (!HTTP_SCHEME.test(markdown)) return markdown;
    if (UNSETTLED.test(markdown) || SCRIPT_PUNCTUATION.test(markdown))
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

// A destination that is empty, or neither plainly a web nor a relative one.
const MAY_HOLD_INERT_LINK =
  /\][:(]\s*(?:\)|<\s*>|(?:<\s*)?(?!https?:)[^\s()<>]*[:&\\])|<(?!https?:)[a-z][\w+.-]*:/i;
// All but the links the apps draw as chips or open as media.
const INERT_SCHEME =
  /^(?!(?:t3-context|t3-citation|model):|data:(?:image|video)\/)[a-z][a-z\d+.-]*:/i;

/** `text` without a character that could start a block, a link or a formula. */
const literalText = (text: string) =>
  text.replace(/[!-/:-@[-`{-~]|^\s/g, (character) => `&#${character.charCodeAt(0)};`);

/**
 * Leaves only the label of each link the app cannot open. The native renderers style a link, and
 * announce it to screen readers, before a tap reaches the app.
 */
export function markdownWithInertLinkLabels(
  markdown: string,
  canOpen: (href: string) => boolean,
  math = true,
): string {
  if (!MAY_HOLD_INERT_LINK.test(markdown)) return markdown;
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  // GFM ends a formula at a URL inside it and md4c does not, so the lookup hides `://`.
  const formulas = math ? markdownMathRanges(source.replaceAll("://", ":__")) : [];
  const tree = formulas.length ? parseMarkdownWithMath(source) : autolinkParser.parse(source);
  const meetsFormula = (start: number, end: number) =>
    formulas.some((formula) => formula.start < end && start < formula.end);
  const definitions = new Map<string, string>();
  const define = (node: Root | RootContent) => {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    if ("children" in node) node.children.forEach(define);
  };
  if (source.includes("]:")) define(tree);
  const edits: NativeAutolinkEdit[] = [];
  const visit = (node: Root | RootContent, inLabel: boolean) => {
    const start = node.position?.start.offset ?? 0;
    const end = node.position?.end.offset ?? start;
    // Both apps link a file path in inline code, so there it becomes text.
    const literal =
      node.type === "text" ||
      (node.type === "inlineCode" && isInlineCodeFileLink(node.value, INLINE_CODE_FILE_LINK_REGEX));
    if (inLabel && literal && !meetsFormula(start, end))
      edits.push({ start, end, content: literalText(node.value) });
    if (!("children" in node)) return;
    const url =
      node.type === "link"
        ? node.url.trim()
        : node.type === "linkReference"
          ? definitions.get(node.identifier)?.trim()
          : undefined;
    const labelStart = node.children[0]?.position?.start.offset ?? end;
    const labelEnd = node.children.at(-1)?.position?.end.offset ?? end;
    const inert =
      url !== undefined &&
      (url === "" || (INERT_SCHEME.test(url) && !canOpen(url))) &&
      !meetsFormula(start, start + 1) &&
      // Without its link an image would become a media block of its own.
      !source.slice(labelStart, labelEnd).includes("![");
    if (inert) edits.push({ start, end: labelStart, content: "" });
    for (const child of node.children) visit(child, inert || inLabel);
    if (inert) edits.push({ start: labelEnd, end, content: "" });
  };
  visit(tree, false);
  return bom + withEdits(source, edits);
}
