import type { Root, RootContent } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";
import {
  isBareLink,
  remarkEndAutolinksAtScriptPunctuation,
} from "@t3tools/shared/markdownScriptPunctuationAutolinks";
import {
  absoluteFilePathMatches,
  inlineCodeFilePathCandidate,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { hasRightToLeftLetter, textDirection } from "@t3tools/shared/textDirection";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);
export type MarkdownNode = Root | RootContent;

const MAX_MARKDOWN_CACHE_ENTRIES = 256;
const MAX_CACHED_MARKDOWN_LENGTH = 65_536;

function createBoundedLruCache<V>(maxEntries: number) {
  const entries = new Map<string, V>();
  return {
    get(key: string): V | undefined {
      const value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key: string, value: V): void {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, value);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
  };
}

const htmlTransformCache = createBoundedLruCache<string>(MAX_MARKDOWN_CACHE_ENTRIES);
const nativeTransformCache = createBoundedLruCache<string>(MAX_MARKDOWN_CACHE_ENTRIES);
const nativeRenderingCache = createBoundedLruCache<string>(MAX_MARKDOWN_CACHE_ENTRIES);
const textDirectionCache = createBoundedLruCache<string>(MAX_MARKDOWN_CACHE_ENTRIES);

// A message usually reaches native unchanged by the HTML pass, so the file link pass after it
// would parse the same text again (~20 ms for a long reply on Android). These passes only read
// the tree; parseMarkdownDocument hands its tree out, so it parses its own.
let lastParse: { readonly markdown: string; readonly root: Root } | null = null;
function parse(markdown: string): Root {
  if (lastParse?.markdown !== markdown) lastParse = { markdown, root: parser.parse(markdown) };
  return lastParse.root;
}

interface MarkdownEdit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

/** remark-parse omits one initial BOM from its source offsets, so they index the text after it. */
export function splitLeadingBom(markdown: string): readonly [bom: string, source: string] {
  return markdown.startsWith("\uFEFF") ? ["\uFEFF", markdown.slice(1)] : ["", markdown];
}

function applyMarkdownEdits(markdown: string, edits: MarkdownEdit[]): string {
  if (edits.length === 0) return markdown;
  const [bom, source] = splitLeadingBom(markdown);
  const parts: string[] = [bom];
  let offset = 0;
  // AST traversal emits disjoint edits in source order.
  for (const edit of edits) {
    parts.push(source.slice(offset, edit.start), edit.content);
    offset = edit.end;
  }
  parts.push(source.slice(offset));
  return parts.join("");
}

function decodeCodePoint(codePoint: number, entity: string): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return entity;
  }
  return String.fromCodePoint(codePoint);
}

export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|amp|apos|gt|lt|nbsp|quot);/gi,
    (entity, decimal: string | undefined, hexadecimal: string | undefined) => {
      if (decimal) {
        return decodeCodePoint(Number.parseInt(decimal, 10), entity);
      }
      if (hexadecimal) {
        return decodeCodePoint(Number.parseInt(hexadecimal, 16), entity);
      }
      switch (entity.toLowerCase()) {
        case "&amp;":
          return "&";
        case "&apos;":
          return "'";
        case "&gt;":
          return ">";
        case "&lt;":
          return "<";
        case "&nbsp;":
          return "\u00a0";
        case "&quot;":
          return '"';
        default:
          return entity;
      }
    },
  );
}

const HTML_TAG = /<!--[\s\S]*?-->|<\/?[a-z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;

function attribute(tag: string, name: string): string | null {
  const attributes = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of tag.matchAll(attributes)) {
    if (match[1]?.toLowerCase() === name) {
      return decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? "");
    }
  }
  return null;
}

function markdownDestination(url: string): string {
  const normalized = url.replace(/[\r\n]/g, "");
  const escaped = normalized.replace(/&/g, isWindowsAbsolutePath(normalized) ? "&amp;" : "\\&");
  return `<${escaped.replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\|/g, "%7C")}>`;
}

const ANCHOR_TAG = /^<\/?a[\s/>]/i;

/** Replacements for the anchor tags still ahead, and how many emitted links are open. */
type AnchorState = { readonly pending: string[]; open: number };

// Code spans keep their text; an odd trailing backslash would escape the closing "]".
function escapeLinkLabel(text: string): string {
  return text
    .replace(/(`+)[\s\S]*?\1|\\*[[\]]/g, (match) =>
      match.startsWith("`") || match.length % 2 === 0
        ? match
        : `${match.slice(0, -1)}\\${match.slice(-1)}`,
    )
    .replace(/\\+$/, (slashes) => (slashes.length % 2 ? `${slashes}\\` : slashes));
}

// An unescaped "!" before the inserted "[" would turn the link into an image.
function bangBefore(text: string, index: number): boolean {
  if (text[index - 1] !== "!") return false;
  let backslashes = 0;
  while (text[index - 2 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 0;
}

/**
 * Pairs `<a>` tags in order. Only a closed anchor with an http(s) or mailto href becomes a
 * Markdown link; any other anchor keeps its text unlinked.
 */
function anchorMarkdown(tags: readonly string[]): AnchorState {
  const replacements = tags.map(() => "");
  const open: Array<{ index: number; href: string | undefined }> = [];
  tags.forEach((tag, index) => {
    if (tag[1] !== "/") {
      const href = attribute(tag, "href")?.trim();
      open.push({ index, href: href && /^(?:https?|mailto):/i.test(href) ? href : undefined });
      return;
    }
    const opening = open.pop();
    if (!opening?.href) return;
    replacements[opening.index] = "[";
    replacements[index] = `](${markdownDestination(opening.href)})`;
  });
  return { pending: replacements, open: 0 };
}

const REST_OF_LINE_BLANK = /[^\S\r\n]*(?:\r|\n|$)/y;
const BACKTICK_FENCE_INFO = /[^`\r\n]*(?:\r|\n|$)/y;

function isLineStart(content: string, index: number): boolean {
  let pos = index;
  while (pos > 0 && content[pos - 1] === " " && index - pos < 3) pos -= 1;
  return pos === 0 || content[pos - 1] === "\n" || content[pos - 1] === "\r";
}

function isEscaped(content: string, index: number): boolean {
  let backslashes = 0;
  while (content[index - 1 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 1;
}

function isFenceOpening(content: string, opening: RegExpExecArray): boolean {
  if (opening[0].length < 3 || !isLineStart(content, opening.index)) return false;
  if (opening[0][0] === "~") return true;
  BACKTICK_FENCE_INFO.lastIndex = opening.index + opening[0].length;
  return BACKTICK_FENCE_INFO.test(content);
}

export function markdownHtmlTags(content: string): RegExpExecArray[] {
  // An HTML block such as <details> can also contain Markdown fences and code spans.
  const codeRanges: Array<{ start: number; end: number }> = [];
  const tags = [...content.matchAll(HTML_TAG)];
  const delimiters = [...content.matchAll(/`+|~{3,}/g)];
  let tagIndex = 0;
  let lastCodeEnd = 0;
  for (let index = 0; index < delimiters.length; index += 1) {
    const opening = delimiters[index]!;
    while (
      tags[tagIndex] &&
      (tags[tagIndex]!.index + tags[tagIndex]![0].length <= opening.index ||
        tags[tagIndex]!.index < lastCodeEnd)
    ) {
      tagIndex += 1;
    }
    if (tags[tagIndex] && opening.index >= tags[tagIndex]!.index) continue;
    const fenced = isFenceOpening(content, opening);
    if (opening[0][0] === "~" && !fenced) continue;
    const escaped = !fenced && isEscaped(content, opening.index);
    const opener = escaped ? opening[0].slice(1) : opening[0];
    if (!opener) continue;
    const openerStart = opening.index + (escaped ? 1 : 0);
    let closingIndex = -1;
    for (let candidate = index + 1; candidate < delimiters.length; candidate += 1) {
      const closing = delimiters[candidate]!;
      if (!fenced && isFenceOpening(content, closing)) break;
      if (!fenced && closing[0] === opener) {
        closingIndex = candidate;
        break;
      }
      if (!fenced || closing[0][0] !== opener[0] || closing[0].length < opener.length) continue;
      REST_OF_LINE_BLANK.lastIndex = closing.index + closing[0].length;
      if (isLineStart(content, closing.index) && REST_OF_LINE_BLANK.test(content)) {
        closingIndex = candidate;
        break;
      }
    }
    if (closingIndex === -1) {
      if (!fenced) continue;
      // An unclosed fence runs to the end of the content, so no later opener matters.
      codeRanges.push({ start: opening.index, end: content.length });
      break;
    }
    const closing = delimiters[closingIndex]!;
    lastCodeEnd = closing.index + closing[0].length;
    codeRanges.push({ start: openerStart, end: lastCodeEnd });
    index = closingIndex;
  }
  return tags.filter(
    (tag) => !codeRanges.some((range) => tag.index >= range.start && tag.index < range.end),
  );
}

/**
 * Called only for parsed HTML nodes, so Markdown code examples keep their literal tags.
 * `anchors` is shared across sibling inline HTML nodes because each of those carries a single tag.
 */
export function markdownHtmlContent(
  content: string,
  options: { readonly anchors?: AnchorState; readonly inTableCell?: boolean } = {},
): string {
  const tags = markdownHtmlTags(content);
  const anchors =
    options.anchors ??
    anchorMarkdown(tags.map((tag) => tag[0]).filter((tag) => ANCHOR_TAG.test(tag)));
  let result = "";
  let end = 0;
  for (const match of tags) {
    const text = content.slice(end, match.index);
    result += anchors.open > 0 ? escapeLinkLabel(text) : text;
    const replacement = htmlTagMarkdown(match[0], anchors, options);
    if (replacement === "[" && bangBefore(result, result.length))
      result = `${result.slice(0, -1)}\\!`;
    result +=
      anchors.open > 0 && /[\s[]/.test(result.at(-1) ?? "")
        ? replacement.replace(/^ /, "")
        : replacement;
    end = match.index + match[0].length;
  }
  const text = content.slice(end);
  return result + (anchors.open > 0 ? escapeLinkLabel(text) : text);
}

function htmlTagMarkdown(
  tag: string,
  anchors: AnchorState,
  options: { readonly inTableCell?: boolean },
): string {
  if (tag.startsWith("<!--")) return "";
  if (ANCHOR_TAG.test(tag)) {
    const replacement = anchors.pending.shift() ?? "";
    if (replacement === "[") anchors.open += 1;
    else if (replacement) anchors.open -= 1;
    return replacement;
  }
  if (/^<img\b/i.test(tag)) {
    const src = attribute(tag, "src");
    if (!src) return "";
    const alt = (attribute(tag, "alt") ?? "").replace(/[\\[\]&]/g, "\\$&");
    return `![${alt}](${markdownDestination(src)})`;
  }
  // A raw newline would end the table row; both parsers decode this reference to one inside the cell.
  const cellBreak = "&#10;";
  // A blank line inside an open link label would end the paragraph before its "]".
  const blockBreak = anchors.open > 0 ? " " : options.inTableCell ? cellBreak : "\n\n";
  if (/^<summary\b/i.test(tag)) return `${blockBreak}**`;
  if (/^<\/summary\s*>/i.test(tag)) return `**${blockBreak}`;
  if (/^<br\b/i.test(tag)) return options.inTableCell ? cellBreak : "  \n";
  if (/^<\/?(?:p|div|details)\b/i.test(tag)) return blockBreak;
  return "";
}

// Anything the parser could read as a tag, comment, declaration or autolink.
const POSSIBLE_HTML = /<\S/;
const BLANK_LINE = /^[ \t]*$/;
const FENCE_START = /^( {0,3})(?:(`{3,})[^`]*$|(~{3,}))/;
const FENCE_END = /^ *(`{3,}|~{3,})[ \t]*$/;
const FENCE_RUN = /`{3,}|~{3,}/;
// A link destination with nothing in it that could hold a backtick or continue past its ")".
const PLAIN_DESTINATION = /^[^\s()"'`<\\]*$/;
const PLAIN_LABEL = /^[^`<\\[]*$/;
const LITERAL_AUTOLINK_START = /^(?:www\.|:\/\/)/i;
const CONTAINS_BARE_AUTOLINK = /(?:www\.|:\/\/)/i;

// False only when the parser cannot produce an HTML node: each possible tag sits in a fenced
// block or in a code span that closes on its line. Answers true where that needs more of
// Markdown: deeper block structure, or a backtick that an escape, link or bare URL may take.
function mayHaveHtmlNode(source: string): boolean {
  let fence: { readonly run: string; readonly indent: number } | undefined;
  // An earlier line of this paragraph may have left a code span, title or label open.
  let unsure = false;
  for (const line of source.split(/\r\n|\r|\n/)) {
    if (fence !== undefined) {
      const run = FENCE_END.exec(line)?.[1];
      const closes = run !== undefined && run[0] === fence.run[0] && run.length >= fence.run.length;
      const indent = line.search(/[^ ]/);
      if (fence.indent === 0) {
        if (closes && indent <= 3) fence = undefined;
        continue;
      }
      if (BLANK_LINE.test(line)) continue;
      // An indented fence may sit in a list item, whose depth is not known here. A line
      // indented less may end the item, and a closing run past column 3 closes only there.
      if (indent < fence.indent || line[indent] === "\t" || (closes && indent > 3)) return true;
      if (closes) fence = undefined;
      continue;
    }
    if (BLANK_LINE.test(line)) {
      unsure = false;
      continue;
    }
    const start = FENCE_START.exec(line);
    if (start) {
      fence = { run: start[2] ?? start[3]!, indent: start[1]!.length };
      unsure = false;
      continue;
    }
    // A fence this scan does not follow would make its closing line look like an opening one.
    if (FENCE_RUN.test(line)) return true;
    if (unsure) {
      if (POSSIBLE_HTML.test(line)) return true;
      continue;
    }
    // Whether a "[" that the next "](" can close is in sight. Any "]" may end a link, which
    // closes the brackets before it, and a "|" may put them in another table cell.
    let labelOpen = false;
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index];
      let skipTo: number | undefined;
      if (char === "<") {
        if (POSSIBLE_HTML.test(line.slice(index, index + 2))) return true;
        continue;
      } else if (char === "\\") {
        if (line[index + 1] !== "`") skipTo = index + 1;
      } else if (
        (char === "w" || char === "W" || char === ":") &&
        LITERAL_AUTOLINK_START.test(line.slice(index, index + 4))
      ) {
        // A bare URL takes the backticks and backslashes in its path as text.
      } else if (char === "`") {
        let end = index + 1;
        while (line[end] === "`") end += 1;
        const run = line.slice(index, end);
        // The span closes at the next run of the same length.
        let close = line.indexOf(run, end);
        while (close !== -1 && (line[close - 1] === "`" || line[close + run.length] === "`")) {
          while (line[close] === "`") close += 1;
          close = line.indexOf(run, close);
        }
        // A pipe may split the span between two table cells.
        if (close !== -1 && !line.slice(end, close).includes("|")) skipTo = close + run.length - 1;
      } else if (char === "]" && line[index + 1] === "(") {
        const close = line.indexOf(")", index + 2);
        // Without its "[" this is text, and a bare URL after the "(" runs on past the ")".
        if (labelOpen && close !== -1 && PLAIN_DESTINATION.test(line.slice(index + 2, close)))
          skipTo = close;
        labelOpen = false;
      } else if (
        (char === "]" && line[index + 1] === "[") ||
        (char === "[" && line[index + 1] === "^")
      ) {
        const close = line.indexOf("]", index + 2);
        const label = close === -1 ? "" : line.slice(index + 2, close);
        // An undefined reference label holding a bare URL lets GFM parse that URL past "]".
        if (close !== -1 && PLAIN_LABEL.test(label) && !CONTAINS_BARE_AUTOLINK.test(label))
          skipTo = close;
        labelOpen = false;
      } else {
        if (char === "[") labelOpen = true;
        else if (char === "]" || char === "|") labelOpen = false;
        continue;
      }
      if (skipTo === undefined) {
        if (POSSIBLE_HTML.test(line.slice(index))) return true;
        unsure = true;
        break;
      }
      index = skipTo;
    }
  }
  return false;
}

export function markdownWithHtml(markdown: string): string {
  if (!/<(?:!--|\/?[a-z])/i.test(markdown)) return markdown;
  const cacheable = markdown.length <= MAX_CACHED_MARKDOWN_LENGTH;
  if (cacheable) {
    const cached = htmlTransformCache.get(markdown);
    if (cached !== undefined) return cached;
  }
  const [, source] = splitLeadingBom(markdown);
  if (!mayHaveHtmlNode(source)) {
    if (cacheable) htmlTransformCache.set(markdown, markdown);
    return markdown;
  }
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (node: MarkdownNode, inTableCell: boolean, inLink: boolean) => {
    if (!("children" in node)) return;
    inTableCell ||= node.type === "tableCell";
    const children: readonly MarkdownNode[] = node.children;
    // Inline HTML arrives one tag per node, so anchors pair across phrasing siblings.
    const anchors =
      node.type === "root" || node.type === "blockquote" || node.type === "listItem"
        ? undefined
        : anchorMarkdown(
            children.flatMap((child) =>
              child.type === "html"
                ? markdownHtmlTags(child.value)
                    .map((tag) => tag[0])
                    .filter((tag) => ANCHOR_TAG.test(tag))
                : [],
            ),
          );
    for (const child of children) {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      const linkLabel = inLink || (anchors?.open ?? 0) > 0;
      if (child.type === "text") {
        if (linkLabel && start !== undefined && end !== undefined) {
          const content = escapeLinkLabel(source.slice(start, end));
          if (content !== source.slice(start, end)) edits.push({ start, end, content });
        }
        continue;
      }
      if (child.type !== "html") {
        visit(child, inTableCell, linkLabel);
        continue;
      }
      const content = markdownHtmlContent(child.value, { anchors, inTableCell });
      if (start === undefined || end === undefined) continue;
      // Text before an outermost link is never edited, so this edit cannot overlap another.
      if (content.startsWith("[") && !linkLabel && bangBefore(source, start))
        edits.push({ start: start - 1, end: start, content: "\\!" });
      edits.push({ start, end, content });
    }
  };
  visit(parse(markdown), false, false);
  const result = applyMarkdownEdits(markdown, edits);
  if (cacheable) htmlTransformCache.set(markdown, result);
  return result;
}

/** Reference definitions as authored, one line each, so a Windows destination keeps its backslashes. */
export function markdownReferenceDefinitions(markdown: string): string[] {
  if (!markdown.includes("]:")) return [];
  // Flattened as the renderer does it: a raw HTML block hides the definitions inside it.
  const flattened = markdownWithHtml(markdown);
  const [, source] = splitLeadingBom(flattened);
  const definitions: string[] = [];
  const visit = (node: MarkdownNode, quotes: number) => {
    if (node.type === "definition") {
      // A wrapped definition drops its indent and the enclosing quotes' markers, not a literal ">".
      const wrap = new RegExp(`(?:\\r\\n|\\r|\\n)(?:[ \\t]*>){0,${quotes}}[ \\t]*`, "g");
      definitions.push(
        source.slice(node.position?.start.offset, node.position?.end.offset).replace(wrap, " "),
      );
    }
    if (!("children" in node)) return;
    for (const child of node.children) visit(child, quotes + (node.type === "blockquote" ? 1 : 0));
  };
  visit(parse(flattened), 0);
  return definitions;
}

/**
 * A reply split into folds and cards renders each fragment as its own document, so each one
 * carries the reply's definitions. The first definition of a label wins, so the fragment's own
 * lead: the renderer then prefers them by its own label matching, with none reimplemented here.
 */
export function withReferenceDefinitions(
  fragment: string,
  replyDefinitions: ReadonlyArray<string>,
): string {
  if (replyDefinitions.length === 0 || !fragment.includes("[")) return fragment;
  const definitions = new Set([...markdownReferenceDefinitions(fragment), ...replyDefinitions]);
  return `${[...definitions].join("\n")}\n\n${fragment}`;
}

// Start only at the beginning of a backtick run to avoid retrying every suffix.
const INLINE_CODE_SPAN = /(?<!`)`+([^`]+)(?=`)/g;
const INLINE_CODE_LINE_ENDING = /\r\n|[\r\n]/g;
const INLINE_CODE_SOURCE_CONTINUATION = /(?:\r\n|[\r\n])(?:[ \t]*>[ \t]?)*/g;

// The native regex stops at whitespace; the shared classifier decides paths with spaces.
function isInlineCodeFileLink(code: string, fileLink: RegExp): boolean {
  return fileLink.test(code) || (/\s/.test(code) && inlineCodeFilePathCandidate(code) !== null);
}

const INDENTED_CODE_OR_TAB = /^(?: {4}| {0,3}\t)/;
const COMPLEX_INLINE_CHARS = /[[\]<>|]/;

// Single-pass scanner for transformNativeMarkdown: skips unified/remark when no candidates exist
// or only simple inline file links need rewriting, falling back to AST on complex GFM syntax.
function scanNativeMarkdownFast(
  source: string,
  fileLink: RegExp | undefined,
  tableBreaks: boolean,
):
  | { readonly kind: "unchanged" }
  | { readonly kind: "edits"; readonly edits: MarkdownEdit[] }
  | { readonly kind: "fallback" } {
  let fence: { readonly run: string; readonly indent: number } | undefined;
  let fastRewriteEligible = true;
  let hasAnyCandidate = false;
  let nonFencedPrev1 = "";
  let nonFencedPrev2 = "";
  const edits: MarkdownEdit[] = [];

  let lineStart = 0;
  while (lineStart <= source.length) {
    let lineEnd = lineStart;
    while (lineEnd < source.length && source[lineEnd] !== "\n" && source[lineEnd] !== "\r") {
      lineEnd += 1;
    }
    const line = source.slice(lineStart, lineEnd);
    const nextLineStart =
      lineEnd >= source.length
        ? source.length + 1
        : source[lineEnd] === "\r" && source[lineEnd + 1] === "\n"
          ? lineEnd + 2
          : lineEnd + 1;

    if (fence !== undefined) {
      const run = FENCE_END.exec(line)?.[1];
      const closes = run !== undefined && run[0] === fence.run[0] && run.length >= fence.run.length;
      const indent = line.search(/[^ ]/);
      if (fence.indent === 0) {
        if (closes && indent <= 3) {
          fence = undefined;
          nonFencedPrev2 = "";
          nonFencedPrev1 = "";
        }
        lineStart = nextLineStart;
        continue;
      }
      if (BLANK_LINE.test(line)) {
        lineStart = nextLineStart;
        continue;
      }
      if (indent < fence.indent || line[indent] === "\t" || (closes && indent > 3)) {
        return { kind: "fallback" };
      }
      if (closes) {
        fence = undefined;
        nonFencedPrev2 = "";
        nonFencedPrev1 = "";
      }
      lineStart = nextLineStart;
      continue;
    }

    if (line.includes("<!--")) {
      return { kind: "fallback" };
    }
    const start = FENCE_START.exec(line);
    if (start) {
      fence = { run: start[2] ?? start[3]!, indent: start[1]!.length };
      nonFencedPrev2 = "";
      nonFencedPrev1 = "";
      lineStart = nextLineStart;
      continue;
    }
    if (FENCE_RUN.test(line)) {
      return { kind: "fallback" };
    }

    if (tableBreaks && isTableDelimiterRow(line) && /[^\s>]/.test(nonFencedPrev2)) {
      return { kind: "fallback" };
    }
    nonFencedPrev2 = nonFencedPrev1;
    nonFencedPrev1 = line;

    if (BLANK_LINE.test(line)) {
      lineStart = nextLineStart;
      continue;
    }

    if (fileLink === undefined) {
      lineStart = nextLineStart;
      continue;
    }

    if (INDENTED_CODE_OR_TAB.test(line)) {
      fastRewriteEligible = false;
    }

    let index = 0;
    let proseStart = 0;

    const scanProseSegment = (segStart: number, segEnd: number) => {
      if (segEnd <= segStart) return;
      const segment = line.slice(segStart, segEnd);
      if (COMPLEX_INLINE_CHARS.test(segment)) {
        fastRewriteEligible = false;
      }
      // Emphasis delimiters adjacent to a path (e.g. `**/tmp/y.log**`) need AST boundary resolution.
      if (segment.includes("/") && /[*_~]/.test(segment)) {
        fastRewriteEligible = false;
      }
      const matches = absoluteFilePathMatches(segment);
      if (matches.length === 0) {
        // A bare URL can run into a following code span, which then is not inline code.
        if (CONTAINS_BARE_AUTOLINK.test(segment)) fastRewriteEligible = false;
        return;
      }
      hasAnyCandidate = true;
      if (!fastRewriteEligible || /[\\&]/.test(segment) || CONTAINS_BARE_AUTOLINK.test(segment)) {
        fastRewriteEligible = false;
        return;
      }
      for (const { index: matchIndex, path } of matches) {
        const escaped = path.replace(/[\\[\]&|]/g, "\\$&");
        edits.push({
          start: lineStart + segStart + matchIndex,
          end: lineStart + segStart + matchIndex + path.length,
          content: `[${escaped}](<${escaped}>)`,
        });
      }
    };

    while (index < line.length) {
      const char = line[index];
      if (char === "\\") {
        if (line[index + 1] === "`") {
          fastRewriteEligible = false;
        }
        index += 2;
        continue;
      }
      if (char === "`") {
        scanProseSegment(proseStart, index);
        let runEnd = index + 1;
        while (line[runEnd] === "`") runEnd += 1;
        const run = line.slice(index, runEnd);
        let close = line.indexOf(run, runEnd);
        while (close !== -1 && (line[close - 1] === "`" || line[close + run.length] === "`")) {
          while (line[close] === "`") close += 1;
          close = line.indexOf(run, close);
        }
        if (close === -1) {
          // An unclosed backtick span may close on a later line of the same paragraph.
          return { kind: "fallback" };
        }
        const rawCode = line.slice(runEnd, close);
        const trimmedCode = rawCode.trim();
        if (isInlineCodeFileLink(trimmedCode, fileLink)) {
          // CommonMark strips one leading/trailing space around padded code spans; defer those.
          if (rawCode !== trimmedCode) {
            return { kind: "fallback" };
          }
          if (parseMarkdownFileLink(rawCode) !== null && !/[<>]/.test(rawCode)) {
            hasAnyCandidate = true;
            if (fastRewriteEligible) {
              const escaped = rawCode.replace(/[\\[\]&|]/g, "\\$&");
              edits.push({
                start: lineStart + index,
                end: lineStart + close + run.length,
                content: `[${escaped}](<${escaped}>)`,
              });
            }
          }
        }
        index = close + run.length;
        proseStart = index;
        continue;
      }
      index += 1;
    }
    scanProseSegment(proseStart, line.length);
    lineStart = nextLineStart;
  }

  if (!hasAnyCandidate) return { kind: "unchanged" };
  if (fastRewriteEligible) return { kind: "edits", edits };
  return { kind: "fallback" };
}

export function markdownWithInlineFileLinks(markdown: string, fileLink: RegExp): string {
  return transformNativeMarkdown(markdown, fileLink, false);
}

function transformNativeMarkdown(
  markdown: string,
  fileLink: RegExp | undefined,
  tableBreaks: boolean,
): string {
  const cacheable = markdown.length <= MAX_CACHED_MARKDOWN_LENGTH;
  const cacheKey = cacheable
    ? `${tableBreaks ? "1" : "0"}:${fileLink ? `${fileLink.source}/${fileLink.flags}` : ""}\u0000${markdown}`
    : "";
  if (cacheable) {
    const cached = nativeTransformCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const [bom, source] = splitLeadingBom(markdown);
  // Fall back to AST when a leading BOM is present so source offsets stay 100% consistent.
  const fast =
    bom.length > 0
      ? ({ kind: "fallback" } as const)
      : scanNativeMarkdownFast(source, fileLink, tableBreaks);
  if (fast.kind === "unchanged") {
    if (cacheable) nativeTransformCache.set(cacheKey, markdown);
    return markdown;
  }
  if (fast.kind === "edits") {
    const rewritten = applyMarkdownEdits(markdown, fast.edits);
    if (cacheable) nativeTransformCache.set(cacheKey, rewritten);
    return rewritten;
  }

  const breakTables = tableBreaks && mayHaveTableUnderText(markdown);
  let linkFiles = false;
  if (fileLink) {
    for (const [, code] of markdown.matchAll(INLINE_CODE_SPAN)) {
      if (
        isInlineCodeFileLink(code!.replace(INLINE_CODE_SOURCE_CONTINUATION, " ").trim(), fileLink)
      ) {
        linkFiles = true;
        break;
      }
    }
  }
  const linkProseFiles = fileLink !== undefined && absoluteFilePathMatches(markdown).length > 0;
  if (!linkFiles && !linkProseFiles && !breakTables) {
    if (cacheable) nativeTransformCache.set(cacheKey, markdown);
    return markdown;
  }
  const edits: MarkdownEdit[] = [];
  const fileEdits: MarkdownEdit[] = [];
  let rewritesPipe = false;
  const visit = (node: MarkdownNode) => {
    if (linkFiles && node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const code = node.value.replace(INLINE_CODE_LINE_ENDING, " ");
      const escaped = code.replace(/[\\[\]&|]/g, "\\$&");
      if (
        start !== undefined &&
        end !== undefined &&
        fileLink !== undefined &&
        isInlineCodeFileLink(code, fileLink) &&
        parseMarkdownFileLink(code) !== null &&
        !/[<>]/.test(code)
      ) {
        const edit = {
          start,
          end,
          content: `[${escaped}](<${escaped}>)`,
        };
        edits.push(edit);
        fileEdits.push(edit);
        if (code.includes("|")) rewritesPipe = true;
      }
    } else if (
      linkProseFiles &&
      node.type === "text" &&
      node.position?.start.offset !== undefined
    ) {
      const start = node.position.start.offset;
      const raw = source.slice(start, node.position.end.offset);
      for (const { index, path } of absoluteFilePathMatches(raw)) {
        // Source offsets stay valid for paths whose own text needs no Markdown decoding.
        if (raw !== node.value && /[\\&]/.test(path)) continue;
        const escaped = path.replace(/[\\[\]&]/g, "\\$&");
        const edit = {
          start: start + index,
          end: start + index + path.length,
          content: `[${escaped}](<${escaped}>)`,
        };
        edits.push(edit);
        fileEdits.push(edit);
      }
    } else if (node.type !== "link" && node.type !== "linkReference" && "children" in node)
      node.children.forEach((child, index) => {
        const previous = node.children[index - 1];
        const start = child.position?.start;
        if (
          breakTables &&
          child.type === "table" &&
          previous?.type === "paragraph" &&
          start?.offset !== undefined &&
          previous.position?.end.line === start.line - 1
        ) {
          let lineStart = start.offset;
          while (lineStart > 0 && !/[\r\n]/.test(source[lineStart - 1]!)) lineStart -= 1;
          // Replace only the container prefix, leaving cell edits disjoint from the table break.
          const [, header = "", , ending = "\n", markers = ""] =
            /^([ \t>]*)([^\r\n]*)(\r\n|\r|\n)([ \t>]*)/.exec(source.slice(lineStart)) ?? [];
          edits.push({
            start: lineStart,
            end: lineStart + header.length,
            content: `${markers.trimEnd()}${ending}${markers}`,
          });
        }
        visit(child);
      });
  };
  visit(parse(markdown));
  // Rewritten pipes can change table structure, so preserve the original pass ordering.
  const result =
    breakTables && rewritesPipe
      ? markdownWithTableBreaks(applyMarkdownEdits(markdown, fileEdits))
      : applyMarkdownEdits(markdown, edits);
  if (cacheable) nativeTransformCache.set(cacheKey, result);
  return result;
}

// A delimiter row such as `|---|:--:|`, possibly inside a blockquote or list item.
function isTableDelimiterRow(line: string): boolean {
  if (!line.includes("-")) return false;
  const row = line.replace(/^[ \t>]+/, "").trim();
  return row
    .replace(/^\||\|$/g, "")
    .split("|")
    .every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function mayHaveTableUnderText(markdown: string): boolean {
  if (!markdown.includes("|")) return false;
  const lines = markdown.split(/\r\n|\r|\n/);
  for (let index = 2; index < lines.length; index += 1) {
    if (isTableDelimiterRow(lines[index]!) && /[^\s>]/.test(lines[index - 2]!)) return true;
  }
  return false;
}

/** md4c starts tables only at paragraph starts; insert breaks to match GFM. */
export function markdownWithTableBreaks(markdown: string): string {
  return transformNativeMarkdown(markdown, undefined, true);
}

// `>` covers a destination continued on a blockquote line.
const WINDOWS_DESTINATION = /\](?:\(|:)[\s>]*<?(?:[A-Za-z]:[\\/]|\\\\)/;

interface DestinationToken {
  readonly start: { readonly offset: number };
  readonly end: { readonly offset: number };
}

/**
 * Markdown reads `C:\work\.t3` as `C:\work.t3`. Web keeps authored Windows destinations
 * literally (see `remarkKeepWindowsPaths` in shared), so escape their backslashes to give
 * both parsers here the same path.
 * Expects authored Markdown: already escaped output would be escaped twice.
 */
function markdownWithWindowsPathDestinations(markdown: string): string {
  // Skips the extra parse for the common message that has no Windows destination.
  if (!WINDOWS_DESTINATION.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  function record(
    this: { resume(): string; sliceSerialize(token: DestinationToken): string },
    token: DestinationToken,
  ) {
    this.resume();
    const authored = this.sliceSerialize(token);
    if (!isWindowsAbsolutePath(authored) || !authored.includes("\\") || /[<>]/.test(authored))
      return;
    const start = token.start.offset;
    const end = token.end.offset;
    const escaped = authored.replaceAll("\\", "\\\\");
    // A bare destination ends at an unescaped `)`, so wrap it to keep `\)` inside.
    const angled = source[start - 1] === "<";
    edits.push({ start, end, content: angled ? escaped : `<${escaped}>` });
  }
  unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(function (this: Processor) {
      (this.data().fromMarkdownExtensions ??= []).push({
        exit: { resourceDestinationString: record, definitionDestinationString: record },
      });
    })
    .parse(markdown);
  return applyMarkdownEdits(markdown, edits);
}

// Only a bare image paragraph gets a native image slot; a linked one would draw full width.
const isImage = (node: MarkdownNode) => node.type === "image" || node.type === "imageReference";
const isSpace = (node: MarkdownNode) =>
  node.type === "break" || (node.type === "text" && node.value.trim() === "");

/**
 * Native Markdown sizes an image as a block only when it starts its paragraph. These are the
 * images web puts on their own line: one alone on its source line, and the images that end a
 * paragraph after its text, like a screenshot after its caption. A row of those can't sit side
 * by side natively, so each gets its own paragraph.
 */
function markdownWithImageParagraphs(markdown: string): string {
  if (!markdown.includes("![")) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits = new Map<number, MarkdownEdit>();
  const split = (start: number, gap: string) => {
    const ending = /\r\n?|\n/.exec(gap)?.[0] ?? "\n";
    edits.set(start, { start, end: start + gap.length, content: ending.repeat(2) });
  };
  for (const block of parse(markdown).children) {
    const blockStart = block.position?.start.offset;
    const blockEnd = block.position?.end.offset;
    if (block.type !== "paragraph" || blockStart === undefined || blockEnd === undefined) continue;
    let trailingStart: number | undefined;
    for (let index = block.children.length - 1; index >= 0; index--) {
      const child = block.children[index]!;
      if (isImage(child)) trailingStart = index;
      else if (!isSpace(child)) break;
    }
    block.children.forEach((child, index) => {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      if (!isImage(child) || start === undefined || end === undefined) return;
      const before = source.slice(blockStart, start);
      const after = source.slice(end, blockEnd);
      const ownsLine = /(?:^|\r|\n)[ \t]*$/.test(before) && /^[ \t]*\\?(?:\r\n?|\n|$)/.test(after);
      if (before.trim() && (ownsLine || (trailingStart !== undefined && index >= trailingStart))) {
        const gap = /[ \t]*(?:\\?(?:\r\n?|\n)[ \t]*)?$/.exec(before)![0];
        split(start - gap.length, gap);
      }
      if (ownsLine && after.trim()) split(end, /^[ \t]*\\?(?:\r\n?|\n)[ \t]*/.exec(after)![0]);
    });
  }
  return applyMarkdownEdits(
    markdown,
    [...edits.values()].sort((a, b) => a.start - b.start),
  );
}

// HTML wrappers can expose Markdown that wasn't in the first AST, so normalize them first.
function normalizedMarkdown(markdown: string): string {
  return markdownWithWindowsPathDestinations(markdownWithHtml(markdown));
}

const autolinkParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkKeepWindowsProsePaths)
  .use(remarkEndAutolinksAtScriptPunctuation);

// md4c links a bare URL only between whitespace and ASCII punctuation; ASCII neighbors it already handles.
const blocksNativeAutolink = (character: string | undefined) =>
  character !== undefined && /[^\0-\x7f\s]/u.test(character);

/**
 * Wraps bare URLs that touch CJK text or full-width punctuation as `<url>` so md4c links them,
 * ending each where web does.
 */
export function markdownWithNativeAutolinks(markdown: string): string {
  if (!/[^\0-\x7f]/u.test(markdown) || !/https?:\/\//i.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "link") {
      const label = node.children.length === 1 ? node.children[0] : undefined;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (
        label?.type === "text" &&
        label.value === node.url &&
        /^https?:\/\/[^\s<>\\]+$/i.test(node.url) &&
        start !== undefined &&
        end !== undefined &&
        isBareLink(node, source) &&
        (blocksNativeAutolink(source[start - 1]) || blocksNativeAutolink(source[end]))
      ) {
        edits.push({ start, end, content: `<${node.url}>` });
      }
      return;
    }
    // md4c may read `$`, `\(` or `\[` as math when math rendering is on, and a URL inside math is not a link.
    const inlineBlock =
      node.type === "paragraph" || node.type === "heading" || node.type === "tableCell";
    if (
      inlineBlock &&
      /\$|\\[([]/.test(source.slice(node.position?.start.offset, node.position?.end.offset))
    )
      return;
    if (node.type !== "linkReference" && "children" in node) node.children.forEach(visit);
  };
  visit(autolinkParser.runSync(autolinkParser.parse(source), source));
  return applyMarkdownEdits(markdown, edits);
}

export function markdownForNativeParsing(markdown: string): string {
  return markdownWithImageParagraphs(markdownWithNativeAutolinks(normalizedMarkdown(markdown)));
}

export function parseMarkdownDocument(markdown: string): Root {
  return parser.parse(normalizedMarkdown(markdown));
}

export function markdownForNativeRendering(markdown: string, fileLink: RegExp): string {
  const cacheable = markdown.length <= MAX_CACHED_MARKDOWN_LENGTH;
  const cacheKey = cacheable ? `${fileLink.source}/${fileLink.flags}\u0000${markdown}` : "";
  if (cacheable) {
    const cached = nativeRenderingCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const result = transformNativeMarkdown(markdownForNativeParsing(markdown), fileLink, true);
  if (cacheable) nativeRenderingCache.set(cacheKey, result);
  return result;
}

/** Native media slots only cover standalone images; nested file embeds must become links. */
export function markdownWithFileEmbeds(
  markdown: string,
  label: (href: string, standalone: boolean) => string | null,
): { markdown: string; fileHrefs: ReadonlySet<string> } {
  const fileHrefs = new Set<string>();
  if (!markdown.includes("![")) return { markdown, fileHrefs };
  const root = parse(markdown);
  const topLevelBlocks = new Set<MarkdownNode>(root.children);
  const definitions = new Map<string, string>();
  const collect = (node: MarkdownNode) => {
    if (node.type === "definition") {
      const identifier = node.identifier.toUpperCase();
      if (!definitions.has(identifier)) definitions.set(identifier, node.url);
    }
    if ("children" in node) node.children.forEach(collect);
  };
  collect(root);
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (node: MarkdownNode, standalone = false, insideLink = false) => {
    if (node.type === "image" || node.type === "imageReference") {
      const href =
        node.type === "image" ? node.url : definitions.get(node.identifier.toUpperCase());
      const name = href === undefined ? null : label(href, standalone);
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (href !== undefined && name !== null && start !== undefined && end !== undefined) {
        const text = name.replace(/[\\[\]`*_~|&<>]/g, "\\$&");
        const url = href.replace(/[\\&]/g, "\\$&").replace(/</g, "%3C").replace(/>/g, "%3E");
        edits.push({ start, end, content: insideLink ? text : `[${text}](<${url}>)` });
        fileHrefs.add(href);
      }
    }
    if ("children" in node)
      node.children.forEach((child) =>
        visit(
          child,
          node.type === "paragraph" && node.children.length === 1 && topLevelBlocks.has(node),
          insideLink || node.type === "link" || node.type === "linkReference",
        ),
      );
  };
  visit(root);
  return { markdown: applyMarkdownEdits(markdown, edits), fileHrefs };
}

const DIRECTION_MARK = { ltr: "‎", rtl: "‏" } as const;

function proseText(node: MarkdownNode): string {
  if (node.type === "text") return node.value;
  if (node.type === "inlineCode" || node.type === "code") return " ";
  if (!("children" in node)) return "";
  const text = node.children.map(proseText).join("");
  return node.type === "paragraph" || node.type === "heading" || node.type === "tableCell"
    ? ` ${text} `
    : text;
}

// The native renderer scans inline code too when it picks a paragraph's direction.
function renderedText(node: MarkdownNode): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (!("children" in node)) return "";
  return node.children.map(renderedText).join("");
}

// A mark inside `[label]` or `<url>` would break the reference or autolink.
function firstLeafOffset(node: MarkdownNode): number | undefined {
  if (
    !("children" in node) ||
    node.children.length === 0 ||
    node.type === "link" ||
    node.type === "linkReference"
  ) {
    return node.position?.start.offset;
  }
  return firstLeafOffset(node.children[0]!);
}

/**
 * The native renderer gives each paragraph the direction of its first letter, so an Arabic
 * line that opens with an English name renders left to right. Like the web's
 * `rehypeTextDirection`, each top-level block follows the majority of its words, and a
 * paragraph whose first letter disagrees gets a direction mark that the renderer reads first.
 */
export function markdownWithTextDirection(markdown: string): string {
  // The parser decodes numeric character references, which can spell right-to-left letters.
  if (
    !hasRightToLeftLetter(markdown) &&
    !(markdown.includes("&#") && hasRightToLeftLetter(decodeHtmlEntities(markdown)))
  ) {
    return markdown;
  }
  const cacheable = markdown.length <= MAX_CACHED_MARKDOWN_LENGTH;
  if (cacheable) {
    const cached = textDirectionCache.get(markdown);
    if (cached !== undefined) return cached;
  }
  const edits: MarkdownEdit[] = [];
  for (const block of parse(markdown).children) {
    if (block.type === "code" || block.type === "html") continue;
    const direction = textDirection(proseText(block));
    if (!direction) continue;
    const mark = (node: MarkdownNode) => {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
        const offset = firstLeafOffset(node);
        const first = renderedText(node).match(/\p{L}/u)?.[0];
        if (offset !== undefined && first && textDirection(first) !== direction) {
          edits.push({ start: offset, end: offset, content: DIRECTION_MARK[direction] });
        }
        return;
      }
      if ("children" in node) node.children.forEach(mark);
    };
    mark(block);
  }
  const result = applyMarkdownEdits(markdown, edits);
  if (cacheable) textDirectionCache.set(markdown, result);
  return result;
}

const ASCII_ESCAPABLE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const REF_DEFINITION_LINE = /^[ \t]{0,3}\[([^\]\r\n]+)\]:[ \t]*(?:<([^>\r\n]+)>|([^\s]+))/;
const ANGLE_SCHEME_AUTOLINK = /^<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]+)>/;
const ANGLE_EMAIL_AUTOLINK = /^<([^@\s<>]+@[^@\s<>]+\.[^@\s<>]+)>/;
const BARE_URL_AT = /^(?:https?:\/\/[^\s<>]+|www\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+[^\s<>]*)/i;
const BARE_EMAIL_HINT = /[\w.+-]@[\w-]+\./;

function unescapeMarkdownDestination(raw: string): string {
  return decodeHtmlEntities(raw.replace(ASCII_ESCAPABLE, "$1"));
}

function isTrailingAutolinkPunct(ch: string): boolean {
  return (
    ch === "?" ||
    ch === "!" ||
    ch === "." ||
    ch === "," ||
    ch === ":" ||
    ch === "*" ||
    ch === "_" ||
    ch === "~" ||
    ch === '"' ||
    ch === "'"
  );
}

function trimGfmAutolinkUrl(raw: string): string {
  let end = raw.length;
  while (end > 0 && isTrailingAutolinkPunct(raw[end - 1]!)) {
    end -= 1;
  }
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  for (let i = 0; i < end; i += 1) {
    const ch = raw[i];
    if (ch === "(") openParen += 1;
    else if (ch === ")") closeParen += 1;
    else if (ch === "[") openBracket += 1;
    else if (ch === "]") closeBracket += 1;
  }
  while (end > 0) {
    const last = raw[end - 1]!;
    if (last === ")" && closeParen > openParen) {
      closeParen -= 1;
      end -= 1;
      while (end > 0 && isTrailingAutolinkPunct(raw[end - 1]!)) {
        end -= 1;
      }
      continue;
    }
    if (last === "]" && closeBracket > openBracket) {
      closeBracket -= 1;
      end -= 1;
      while (end > 0 && isTrailingAutolinkPunct(raw[end - 1]!)) {
        end -= 1;
      }
      continue;
    }
    break;
  }
  return raw.slice(0, end);
}

function parseLinkDestination(
  line: string,
  openParenIndex: number,
): { url: string; endIndex: number } | null {
  let i = openParenIndex + 1;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  if (i >= line.length) return null;
  if (line[i] === "<") {
    let close = i + 1;
    while (close < line.length) {
      if (line[close] === "\\") {
        close += 2;
        continue;
      }
      if (line[close] === ">") break;
      close += 1;
    }
    if (close >= line.length) return null;
    const raw = line.slice(i + 1, close);
    let end = close + 1;
    while (end < line.length && line[end] !== ")") {
      if (line[end] === "\\") {
        end += 2;
        continue;
      }
      end += 1;
    }
    if (end >= line.length) return null;
    return { url: unescapeMarkdownDestination(raw), endIndex: end };
  }
  let end = i;
  let depth = 0;
  let urlEnd = -1;
  while (end < line.length) {
    const ch = line[end];
    if (ch === "\\") {
      end += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      end += 1;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) {
        if (urlEnd === -1) urlEnd = end;
        return {
          url: unescapeMarkdownDestination(line.slice(i, urlEnd)),
          endIndex: end,
        };
      }
      depth -= 1;
      end += 1;
      continue;
    }
    if ((ch === " " || ch === "\t") && urlEnd === -1) {
      urlEnd = end;
    }
    end += 1;
  }
  return null;
}

function extractMarkdownLinkUrlsFromAst(markdown: string): ReadonlyArray<string> {
  const tree = parseMarkdownDocument(markdown);
  const definitions = new Map<string, string>();
  const urls = new Set<string>();
  const collectDefinitions = (node: MarkdownNode) => {
    if (node.type === "definition" && node.url.length > 0 && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    if ("children" in node) {
      for (const child of node.children) collectDefinitions(child);
    }
  };
  const collectLinks = (node: MarkdownNode) => {
    if (node.type === "link" && node.url.length > 0) {
      urls.add(node.url);
    } else if (node.type === "linkReference") {
      const url = definitions.get(node.identifier);
      if (url) urls.add(url);
    }
    if ("children" in node) {
      for (const child of node.children) collectLinks(child);
    }
  };
  collectDefinitions(tree);
  collectLinks(tree);
  return [...urls];
}

/**
 * Fast single-pass extractor for Markdown link URLs so `EnrichedMarkdownText` can initialize
 * `linkVariants` and `linkPillContent` synchronously on render #1 without waiting for native
 * `onLinksChange` to force a second layout pass. Falls back to the CommonMark/GFM parser on
 * multiline or indented constructs where line scanning could diverge.
 */
export function extractMarkdownLinkUrls(markdown: string): ReadonlyArray<string> {
  if (
    !markdown.includes("](") &&
    !markdown.includes("]:") &&
    !markdown.includes("<") &&
    !markdown.includes("://") &&
    !/www\./i.test(markdown) &&
    !BARE_EMAIL_HINT.test(markdown)
  ) {
    return [];
  }
  const [, source] = splitLeadingBom(markdown);
  const urls = new Set<string>();
  const definitions = new Map<string, string>();
  const nonFencedLines: string[] = [];
  let fence: { readonly run: string; readonly indent: number } | undefined;
  let mayStartDefinition = true;

  for (const line of source.split(/\r\n|\r|\n/)) {
    if (fence !== undefined) {
      const run = FENCE_END.exec(line)?.[1];
      const closes = run !== undefined && run[0] === fence.run[0] && run.length >= fence.run.length;
      const indent = line.search(/[^ ]/);
      if (closes && indent <= 3) fence = undefined;
      continue;
    }
    if (
      line.includes("<!--") ||
      INDENTED_CODE_OR_TAB.test(line) ||
      // GFM links bare emails; the line scan does not follow their rules.
      BARE_EMAIL_HINT.test(line)
    ) {
      return extractMarkdownLinkUrlsFromAst(markdown);
    }
    const start = FENCE_START.exec(line);
    if (start) {
      fence = { run: start[2] ?? start[3]!, indent: start[1]!.length };
      mayStartDefinition = false;
      continue;
    }
    const def = REF_DEFINITION_LINE.exec(line);
    const canStartDefinition = mayStartDefinition;
    mayStartDefinition = def !== null || BLANK_LINE.test(line);
    if (def) {
      // A definition cannot interrupt a paragraph, so this line may be paragraph text.
      if (!canStartDefinition) return extractMarkdownLinkUrlsFromAst(markdown);
      const label = def[1]!.trim().replace(/\s+/g, " ").toLowerCase();
      const dest = def[2] ?? def[3];
      if (dest && !definitions.has(label)) {
        definitions.set(label, unescapeMarkdownDestination(dest));
      }
      continue;
    }
    nonFencedLines.push(line);
  }

  for (const line of nonFencedLines) {
    // Track open bracket positions along with whether they belong to an image (`![`).
    const bracketStack: Array<{ readonly isImage: boolean; readonly start: number }> = [];
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "`") {
        let end = i + 1;
        while (line[end] === "`") end += 1;
        const run = line.slice(i, end);
        let close = line.indexOf(run, end);
        while (close !== -1 && (line[close - 1] === "`" || line[close + run.length] === "`")) {
          while (line[close] === "`") close += 1;
          close = line.indexOf(run, close);
        }
        if (close === -1) {
          // Could be a multiline code span; delegate to the AST parser.
          return extractMarkdownLinkUrlsFromAst(markdown);
        }
        i = close + run.length - 1;
        continue;
      }
      if (ch === "[") {
        const isImage = i > 0 && line[i - 1] === "!" && !bangEscaped(line, i - 1);
        bracketStack.push({ isImage, start: i });
        continue;
      }
      if (ch === "]") {
        const opener = bracketStack.pop();
        if (opener && line[i + 1] === "(") {
          const parsed = parseLinkDestination(line, i + 1);
          if (!parsed) {
            // Destination may span multiple lines; delegate to the AST parser.
            return extractMarkdownLinkUrlsFromAst(markdown);
          }
          if (!opener.isImage && parsed.url.length > 0) {
            urls.add(parsed.url);
          }
          i = parsed.endIndex;
          continue;
        } else if (opener && definitions.size > 0) {
          if (line[i + 1] === "[") {
            const refClose = line.indexOf("]", i + 2);
            if (refClose !== -1) {
              const rawRef = line.slice(i + 2, refClose) || line.slice(opener.start + 1, i);
              if (!opener.isImage) {
                const refUrl = definitions.get(rawRef.trim().replace(/\s+/g, " ").toLowerCase());
                if (refUrl) urls.add(refUrl);
              }
              i = refClose;
              continue;
            }
          } else if (!opener.isImage) {
            const shortcut = line
              .slice(opener.start + 1, i)
              .trim()
              .replace(/\s+/g, " ")
              .toLowerCase();
            const refUrl = definitions.get(shortcut);
            if (refUrl) urls.add(refUrl);
          }
        }
        continue;
      }
      if (ch === "<") {
        const rest = line.slice(i);
        const schemeMatch = ANGLE_SCHEME_AUTOLINK.exec(rest);
        if (schemeMatch) {
          urls.add(schemeMatch[1]!);
          i += schemeMatch[0].length - 1;
          continue;
        }
        const emailMatch = ANGLE_EMAIL_AUTOLINK.exec(rest);
        if (emailMatch) {
          urls.add(`mailto:${emailMatch[1]!}`);
          i += emailMatch[0].length - 1;
          continue;
        }
        continue;
      }
      // GFM starts `http` after any non-letter and `www.` after any non-alphanumeric.
      if (
        ((ch === "h" || ch === "H") && (i === 0 || !/[A-Za-z]/.test(line[i - 1]!))) ||
        ((ch === "w" || ch === "W") && (i === 0 || !/[A-Za-z0-9]/.test(line[i - 1]!)))
      ) {
        const match = BARE_URL_AT.exec(line.slice(i));
        if (match) {
          // A URL inside a link/image label needs full CommonMark resolution so the link
          // destination wins, and a "|" may end a table cell inside the URL.
          if (bracketStack.length > 0 || match[0].includes("|")) {
            return extractMarkdownLinkUrlsFromAst(markdown);
          }
          const cleaned = trimGfmAutolinkUrl(match[0]);
          if (cleaned.length > 0) {
            urls.add(/^www\./i.test(cleaned) ? `http://${cleaned}` : cleaned);
          }
          i += match[0].length - 1;
        }
      }
    }
  }

  return [...urls];
}

function bangEscaped(line: string, bangIndex: number): boolean {
  let slashes = 0;
  while (bangIndex - 1 - slashes >= 0 && line[bangIndex - 1 - slashes] === "\\") {
    slashes += 1;
  }
  return slashes % 2 === 1;
}
