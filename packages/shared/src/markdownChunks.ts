import type { RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { maskMarkdownFrontmatter } from "./markdownFrontmatter.ts";
import { markdownLinkDestinationScanner } from "./markdownLinks.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";

// About one screen of rendered Markdown; parsing costs up to ~40 ms per KB with tables and math.
const CHUNK_TARGET_CHARS = 4 * 1024;
// A chunk past this (one huge fence or HTML block) is too slow to parse at once; show source.
export const LARGE_MARKDOWN_CHUNK_MAX_CHARS = 128 * 1024;
// Mounting a table's cells costs far more than parsing them, so web cuts a table too long to render
// into pieces of this size.
export const MARKDOWN_TABLE_PIECE_CHARS = 16 * 1024;
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_OPEN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|\r?$)/;
// A thematic break, or a "---" setext underline; no paragraph stays open after either. A lone
// "===" is paragraph text unless it underlines one, so it is left out.
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*\r?$/;
const TABLE_DELIMITER = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?\r?$/;
// A column-0 paragraph, quote or table after a blank line closes any open list, quote or table.
const BLOCK_START = /^[\p{L}\p{N}`[!|>]/u;
const LIST_ITEM = /^( {0,3}(?:[-*+]|\d{1,9}[.)]))([ \t]+|(?=\r?$))/;
// Further markers on an item's first line open nested items that start on the same line.
const NESTED_LIST_MARKER = /([-*+]|\d{1,9}[.)])([ \t]+|(?=\r?$))/gy;
const BLOCK_QUOTE = /^ {0,3}>/;
const DISPLAY_MATH_OPEN = /^ {0,3}\$\$/;
// Only as many `$` close this, but the scan below takes the first `$$`.
const LONG_MATH_OPEN = /^ {0,3}\${3}/;
const BRACKET_MATH_OPEN = /^ {0,3}\\\[[ \t]*\r?$/;
// A bare quoted `$$` that closes display math leaves no paragraph for the next line to continue.
const QUOTED_MATH_FENCE = /^ {0,3}\$\$[ \t]*\r?$/;
// An unescaped `$$` ending the line closes display math; an escaped `\$$` does not.
const DISPLAY_MATH_CLOSE = /(?:^|[^\\$]|\\\$)(?:\\\\)*\$\$[ \t]*\r?$/;
// `$$x$$ text` is a paragraph that starts with inline math, not a display math block.
const INLINE_MATH_LINE = /^ {0,3}(\${2,})[^$\r\n].*?(?<!\$)\1(?!\$)(?=[ \t]*[^ \t\r\n])/;
// Text after the closing `$$` makes the preview render the lines since `$$` as a paragraph, not display math.
// A run starts only after a non-`$` (or an escaped `$`), so a long `$` run is not retried at every offset.
const INLINE_MATH_CLOSE = /(?:^|[^\\$]|\\\$)(?:\\\\)*\${2,}(?!\$)[ \t]*[^ \t\r\n]/;
// CommonMark HTML blocks of types 1-5 and display math run past blank lines until their closer.
const SPANNING_BLOCKS: ReadonlyArray<readonly [open: RegExp, close: RegExp]> = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?=[ \t>]|\r?$)/i, /<\/(?:script|pre|style|textarea)>/i],
  // "<!-->" and "<!--->" close themselves, so the closer is searched from just after "<!".
  [/^ {0,3}<!(?=--)/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [DISPLAY_MATH_OPEN, /\$\$/],
  [BRACKET_MATH_OPEN, /\\\][ \t]*\r?$/],
];
// With math off, `$$` and `\[` are plain text.
const TEXT_SPANNING_BLOCKS = SPANNING_BLOCKS.filter(
  ([open]) => open !== DISPLAY_MATH_OPEN && open !== BRACKET_MATH_OPEN,
);
const spanningBlocks = (math: boolean) => (math ? SPANNING_BLOCKS : TEXT_SPANNING_BLOCKS);

// CommonMark type-6 block tags start an HTML block even with trailing text or across lines.
const HTML_BLOCK_TAG =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t>]|\/>|\r?$)/i;
const INLINE_HTML_TAG =
  /(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\r\n]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t\r\n]*>)/y;
// CommonMark type-7 HTML blocks require a complete standalone open or closing tag on the line.
const HTML_STANDALONE_TAG = new RegExp(`^ {0,3}${INLINE_HTML_TAG.source}[ \t]*\r?$`);
const BLANK_LINE = /^[ \t]*\r?$/;
// A tab after `>` is left in the content, so tab-indented quote lines never count as headings.
const QUOTE_MARKERS = /^(?: {0,3}> ?)+/;
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/;
const QUOTED_FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/;
// Quoted lines after which a line scan cannot tell code from text: indented code, raw HTML,
// display math and footnote definitions.
const QUOTED_UNSURE = /^(?: {4}| *\t| {0,3}(?:<|\$\$|\\\[|\[\^[^\]]+\]:))/;
const QUOTED_BLANK_LINE = /^(?: {0,3}>)+[ \t]*\r?$/;
const closesAtBlankLine = (next: string) => BLANK_LINE.test(next);
const neverCloses = () => false;
const flowParser = unified().use(remarkParse).use(remarkGfm).freeze();
const HTML_FLOW_MAX_CHARS = 8 * 1024;
// Parsing is far slower than the line scan, so a whole document shares one budget.
const HTML_PARSE_BUDGET_CHARS = 16 * 1024;
// Charge for parser startup even when a block is only a few characters long.
const MIN_FLOW_PARSE_COST = 512;
const SETEXT_EQUALS = /^ {0,3}=+[ \t]*\r?$/;
// A plain line in this position cannot be a table, link definition, or block opener.
const PLAIN_PROSE = /^ {0,3}[\p{L}\p{N}][^|\r]*\r?$/u;
// "inline-code" is a paragraph line that starts inside a code span opened on an earlier line,
// "comment" a line that starts inside an HTML comment opened on an earlier one.
// "code-end" is the last non-blank line of a code block nested in a list item or quote.
type FlowLineKind = "indented-code" | "paragraph" | "inline-code" | "comment" | "code-end";

/** Classifies candidate lines in ascending, 1-based order, with one parse budget per document. */
export function markdownFlowLineLookup(source: string) {
  const knownLines = new Map<number, FlowLineKind>();
  const chunks =
    source.length <= HTML_PARSE_BUDGET_CHARS
      ? [{ text: source, lines: Infinity }]
      : splitMarkdownBlocks(source, 0, knownLines).chunks;
  let remaining = HTML_PARSE_BUDGET_CHARS;
  let precedingLines = 0;
  let chunkIndex = 0;
  let kinds: ReturnType<typeof classifyFlowLines> | undefined;

  return (line: number) => {
    const known = knownLines.get(line);
    if (known) return known;
    let chunk = chunks[chunkIndex];
    while (chunk && line > precedingLines + chunk.lines) {
      precedingLines += chunk.lines;
      chunk = chunks[++chunkIndex];
      kinds = undefined;
    }
    if (!chunk) return undefined;
    if (kinds === undefined) {
      const cost = Math.max(chunk.text.length, MIN_FLOW_PARSE_COST);
      if (cost > remaining) return undefined;
      remaining -= cost;
      kinds = classifyFlowLines(chunk.text);
    }
    return kinds.get(line - precedingLines);
  };
}

function classifyFlowLines(source: string) {
  const kinds = new Map<number, FlowLineKind>();
  const nodes = [...flowParser.parse(source).children];
  const topLevelCount = nodes.length;
  const bomOffset = source.startsWith("\uFEFF") ? 1 : 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const position = node.position;
    if (node.type === "paragraph" && position) {
      for (let line = position.start.line; line <= position.end.line; line++) {
        kinds.set(line, "paragraph");
      }
      if (position.end.line > position.start.line) nodes.push(...node.children);
    } else if (node.type === "inlineCode" && position) {
      for (let line = position.start.line + 1; line <= position.end.line; line++) {
        kinds.set(line, "inline-code");
      }
    } else if (node.type === "html" && position && node.value.startsWith("<!--")) {
      for (let line = position.start.line + 1; line <= position.end.line; line++) {
        kinds.set(line, "comment");
      }
    } else if (node.type === "code" && position && i < topLevelCount) {
      // From the line start, so a fence indented one to three spaces counts too.
      const first = source[(position.start.offset ?? 0) - position.start.column + 1 + bomOffset];
      if (first !== " " && first !== "\t") continue;
      for (let line = position.start.line; line <= position.end.line; line++) {
        kinds.set(line, "indented-code");
      }
    } else if (node.type === "code" && position) {
      // Nested code ends on its last non-blank line, closer or not. A fence's first line opens it;
      // an indented block's first line is already code.
      const start = (position.start.offset ?? 0) + bomOffset;
      const text = source.slice(start, (position.end.offset ?? 0) + bomOffset).trimEnd();
      const last = position.start.line + text.split(/\r\n?|\n/u).length - 1;
      const first = position.start.line + (source[start] === " " || source[start] === "\t" ? 0 : 1);
      for (let at = first; at < last; at++) kinds.set(at, "indented-code");
      kinds.set(last, "code-end");
    } else if ("children" in node) nodes.push(...node.children);
  }
  return kinds;
}

function indentationColumn(whitespace: string, column = 0): number {
  for (const character of whitespace) {
    column += character === "\t" ? 4 - (column % 4) : 1;
  }
  return column;
}

// A <details> or <table> wraps the Markdown between its tags, across the blank lines that end
// each HTML block, so a cut waits until the ones an HTML block opened are closed.
const WRAPPER_TAG = /<(\/?)(?:details|table)(?=[\s/>]|$)/gi;
// An end tag that never comes, or back-to-back wrappers, must not make one huge piece.
const WRAPPED_MAX_CHARS = 32 * 1024;

function withoutComments(line: string): string {
  let kept = "";
  let at = 0;
  for (let open = line.indexOf("<!--"); open !== -1; open = line.indexOf("<!--", at)) {
    const close = line.indexOf("-->", open + 4);
    if (close === -1) break;
    kept += line.slice(at, open);
    at = close + 3;
  }
  return kept + line.slice(at);
}

function openedWrappers(line: string): number {
  let opened = 0;
  for (const [, closing] of withoutComments(line).matchAll(WRAPPER_TAG)) {
    opened += closing ? -1 : 1;
  }
  return opened;
}

// Every opener below starts with one of these after at most three spaces, so prose skips them.
const CLOSER_MARKERS = new Set(["`", "~", "<", "$", "\\"]);
const NON_PARAGRAPH_MARKERS = new Set([...CLOSER_MARKERS, "#", ">", "-", "*", "_"]);
const THEMATIC_MARKERS = new Set(["-", "*", "_"]);

function markerAfterIndent(text: string): string {
  let i = 0;
  while (i < 3 && text.charCodeAt(i) === 32) i++;
  return text.charAt(i);
}

/** Whether `text` opens a block that ends a paragraph and is not one itself. */
function opensNonParagraph(text: string, math: boolean): boolean {
  if (!NON_PARAGRAPH_MARKERS.has(markerAfterIndent(text))) return false;
  return (
    ATX_HEADING.test(text) ||
    THEMATIC_BREAK.test(text) ||
    BLOCK_QUOTE.test(text) ||
    FENCE_OPEN.test(text) ||
    HTML_BLOCK_TAG.test(text) ||
    spanningBlocks(math).some(([open]) => open.test(text))
  );
}

/** Null means the block ends on this line. Undefined means no block opens. */
function blockCloser(line: string, math: boolean): ((line: string) => boolean) | null | undefined {
  if (!CLOSER_MARKERS.has(markerAfterIndent(line))) return undefined;
  const fence = FENCE_OPEN.exec(line)?.[1];
  if (fence) {
    return (next) => {
      if (markerAfterIndent(next) !== fence[0]) return false;
      const match = FENCE_OPEN.exec(next);
      const closer = match?.[1];
      return (
        match !== null &&
        closer !== undefined &&
        closer[0] === fence[0] &&
        closer.length >= fence.length &&
        BLANK_LINE.test(next.slice(match[0].length))
      );
    };
  }
  for (const [open, close] of spanningBlocks(math)) {
    const opener = open.exec(line)?.[0];
    if (opener === undefined) continue;
    return close.test(line.slice(opener.length)) ? null : (next) => close.test(next);
  }
  return HTML_BLOCK_TAG.test(line) ? closesAtBlankLine : undefined;
}

export interface MarkdownChunk {
  readonly text: string;
  readonly lines: number;
  readonly separator?: "\n" | "\r";
  /** The long table this piece holds a part of. A first part ends the piece; others start it. */
  readonly table?: MarkdownLongTable;
  readonly tablePart?: MarkdownTablePart;
}

export type MarkdownTablePart = "first" | "middle" | "last";

/** A table cut into several pieces, which share this object. */
export interface MarkdownLongTable {
  readonly source: string;
  /** The header and delimiter lines. */
  readonly head: string;
  /**
   * Rows of the widest cells of every column, so a piece can lay out columns as the whole does.
   * Empty unless the client asked for `tablePieceChars`.
   */
  readonly ruler: readonly string[];
  /** The piece it starts in, when its cells reference document footnotes. */
  readonly firstRefChunk?: number;
}

const FRONTMATTER_OPEN = /^\uFEFF?---[ \t]*\r?$/;
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*\r?$/;
// Cap the lookahead for a frontmatter closer; a leading rule with none is a thematic break.
const FRONTMATTER_MAX_LINES = 1000;

// A bare CR ends a line too; CRLF lines keep their `\r`, which the patterns here allow.
function nextLineBreak(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || (code === 13 && text.charCodeAt(i + 1) !== 10)) return i;
  }
  return text.length;
}

const hasFrontmatterClose = (lines: readonly string[]) =>
  lines.slice(1, FRONTMATTER_MAX_LINES + 1).some((line) => FRONTMATTER_CLOSE.test(line));

// Footnotes are collected separately so body pieces do not each render their own footnote section.
const LINK_DEFINITION_START = /^ {0,3}\[(?!\^)/;
const LINK_LABEL_MAX_CHARS = 999;
const LINK_TITLE_START = /^[ \t]*(["'(])/;
// Definitions past this are not repeated into every piece; their parse cost would outweigh links.
const SHARED_DEFINITIONS_MAX_CHARS = 16 * 1024;
const SHARED_FOOTNOTES_MAX_CHARS = 64 * 1024;
// Like micromark, labels end only at ASCII space, tab or line endings; other whitespace is part of them.
const FOOTNOTE_DEFINITION_START = /^ {0,3}\[\^((?:[^ \t\n\r\\[\]]|\\[^\r\n])+)\]:/;
const FOOTNOTE_CONTINUATION_INDENT = /^(?: {4}| {0,3}\t)/;
// Quote and list markers before a line's content; a definition after them belongs to a container.
const CONTAINER_MARKERS = /^(?: {0,3}(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+))+/;
// Narrower than continuations: inside a list, spaces then a tab stay list content.
const BODY_CODE_INDENT = /^(?: {4}|\t)/;
const LIST_ITEM_START = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|\r?$)/;
const FOOTNOTE_BLOCK_INTERRUPT = /^ {0,3}(?:>|[-*+](?:[ \t]|\r?$)|\d{1,9}[.)](?:[ \t]|\r?$))/;
const definitionParser = unified().use(remarkParse);

/** The raw label of a definition starting on `lines[start]`, read through `content` of each line. */
function definitionLabel(
  lines: readonly string[],
  start: number,
  content = (line: string) => line,
): string | undefined {
  const opener = LINK_DEFINITION_START.exec(content(lines[start]!));
  if (!opener) return;

  let column = opener[0].length;
  let labelChars = 0;
  const label: string[] = [];
  for (let index = start; index < lines.length; index++) {
    const line = content(lines[index]!);
    if (BLANK_LINE.test(line)) return;
    const end = line.endsWith("\r") ? line.length - 1 : line.length;
    const from = column;
    for (; column < end && labelChars <= LINK_LABEL_MAX_CHARS; column++, labelChars++) {
      const char = line[column];
      if (char === "]") {
        label.push(line.slice(from, column));
        return line[column + 1] === ":" ? label.join("\n") : undefined;
      }
      if (char === "[") return;
      if (char === "\\" && /[\\[\]]/.test(line[column + 1] ?? "")) {
        column++;
        labelChars++;
      }
    }
    if (labelChars > LINK_LABEL_MAX_CHARS) return;
    label.push(line.slice(from, end));
    column = 0;
  }
}

const hasDefinitionLabel = (lines: readonly string[], start: number) =>
  definitionLabel(lines, start) !== undefined;

function endsDefinitionRun(line: string, texDelimiters: boolean) {
  // The preview treats display math as a block even when plain Remark would consume its opener.
  // Only web's renderer reads `\[` as math; mobile's md4c keeps it as a definition destination.
  return (
    BLANK_LINE.test(line) ||
    BLOCK_QUOTE.test(line) ||
    ATX_HEADING.test(line) ||
    THEMATIC_BREAK.test(line) ||
    FENCE_OPEN.test(line) ||
    DISPLAY_MATH_OPEN.test(line) ||
    (texDelimiters && BRACKET_MATH_OPEN.test(line))
  );
}

function findTitleEnd(
  lines: readonly string[],
  start: number,
  opener: RegExpExecArray,
  texDelimiters: boolean,
) {
  const closer = opener[1] === "(" ? ")" : opener[1];
  let column = opener[0].length;
  for (let index = start; index < lines.length; index++) {
    const line = lines[index]!;
    if (endsDefinitionRun(line, texDelimiters)) return;
    for (; column < line.length; column++) {
      const char = line[column];
      if (char === closer) return BLANK_LINE.test(line.slice(column + 1)) ? index : undefined;
      if (char === "\\" && (line[column + 1] === closer || line[column + 1] === "\\")) column++;
    }
    column = 0;
  }
}

function readLinkDefinitions(lines: readonly string[], start: number, texDelimiters: boolean) {
  const definitions = new Map<number, { text?: string; end: number; identifier: string }>();
  let chars = lines[start]!.length;
  if (chars >= SHARED_DEFINITIONS_MAX_CHARS) return definitions;
  let end = start + 1;
  let capped = false;
  for (; end < lines.length; end++) {
    const line = lines[end]!;
    if (endsDefinitionRun(line, texDelimiters)) break;
    chars += line.length + 1;
    if (chars >= SHARED_DEFINITIONS_MAX_CHARS) {
      capped = true;
      break;
    }
  }

  const text = lines.slice(start, end).join("\n");
  let partialTitleStart: number | undefined;
  for (const node of definitionParser.parse(text).children) {
    if (node.type !== "definition" || !node.position) break;
    const { start: from, end: to } = node.position;
    const firstLine = start + from.line - 1;
    if (!LINK_DEFINITION_START.test(lines[firstLine]!)) break;
    const lastLine = start + to.line - 1;
    definitions.set(firstLine, {
      text: text.slice(from.offset, to.offset),
      end: lastLine,
      identifier: node.identifier,
    });
    partialTitleStart =
      capped && node.title == null && LINK_TITLE_START.test(lines[lastLine + 1] ?? "")
        ? firstLine
        : undefined;
  }
  if (partialTitleStart !== undefined) {
    // Retry at the candidate's label before looking beyond the batch limit.
    if (partialTitleStart !== start) {
      definitions.delete(partialTitleStart);
    } else {
      const titleStart = definitions.get(start)!.end + 1;
      const opener = LINK_TITLE_START.exec(lines[titleStart]!)!;
      const titleEnd = findTitleEnd(lines, titleStart, opener, texDelimiters);
      if (titleEnd !== undefined && titleEnd >= end) {
        const full = definitionParser.parse(lines.slice(start, titleEnd + 1).join("\n"))
          .children[0];
        if (full?.type === "definition" && full.title != null) {
          definitions.set(start, { end: titleEnd, identifier: full.identifier });
        }
      }
    }
  }
  return definitions;
}

function isSpanningBlockOpen(line: string, math: boolean): boolean {
  const firstChar = line.trimStart()[0];
  if (firstChar !== "<" && firstChar !== "$" && firstChar !== "\\") return false;
  return spanningBlocks(math).some(([open]) => open.test(line));
}

/** An empty list item whose content column is `column`, nesting bullets past eleven columns. */
function emptyListItemOpener(column: number): string {
  let prefix = "";
  let remaining = column;
  for (; remaining > 11; remaining -= 2) prefix += "- ";
  // An empty item's content starts one column after its marker: `-` or `1.` through `100000000.`.
  return remaining <= 2 ? `${prefix}-` : `${prefix}1${"0".repeat(remaining - 3)}.`;
}

function interruptsFootnoteDefinition(
  line: string,
  math: boolean,
  paragraphOpen: boolean,
): boolean {
  return (
    (line.includes("[^") && FOOTNOTE_DEFINITION_START.test(line)) ||
    ATX_HEADING.test(line) ||
    THEMATIC_BREAK.test(line) ||
    FENCE_OPEN.test(line) ||
    FOOTNOTE_BLOCK_INTERRUPT.test(line) ||
    HTML_BLOCK_TAG.test(line) ||
    HTML_STANDALONE_TAG.test(line) ||
    // Inline `$$` math only continues a footnote lazily when a paragraph is open to take it.
    (isSpanningBlockOpen(line, math) && !(paragraphOpen && INLINE_MATH_LINE.test(line)))
  );
}

function opensFootnoteParagraph(content: string, math: boolean): boolean {
  const block = content.trimStart();
  return block !== "" && !interruptsFootnoteDefinition(block, math, true);
}

// Mirrors micromark's normalizeIdentifier so chunks match footnotes exactly as one render would.
function footnoteLabelKey(label: string): string {
  return label
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase();
}

/** Last lines of the footnote definitions inside quotes and lists, by first line. */
function readContainedFootnotes(lines: readonly string[], start: number) {
  const found = new Map<number, number>();
  let tree;
  try {
    // Parse with math so quoted display math stays math, as in the preview. remark-math ends a
    // note at `$$x$$ text`, which the preview keeps in it, so that line's first `$` is masked.
    const parsed = lines.map((line) => {
      const content = containedContent(line);
      return INLINE_MATH_LINE.test(content)
        ? line.slice(0, line.length - content.length) + content.replace("$", "x")
        : line;
    });
    tree = parseMarkdownWithMath(parsed.join("\n"));
  } catch {
    // Deeply nested containers can exhaust the parser's stack; those definitions stay local.
    return found;
  }
  const pending: Array<readonly [node: RootContent, contained: boolean]> = tree.children.map(
    (node) => [node, false],
  );
  for (const [node, contained] of pending) {
    if (contained && node.type === "footnoteDefinition" && node.position) {
      // The definition's own end also covers the blank lines it absorbed after its content.
      const end = node.children.at(-1)?.position?.end.line ?? node.position.start.line;
      found.set(start + node.position.start.line - 1, start + end - 1);
    } else if ("children" in node) {
      const containsChildren = contained || node.type === "blockquote" || node.type === "list";
      for (const child of node.children) pending.push([child, containsChildren]);
    }
  }
  return found;
}

// Quote, list and footnote openers before a line's content, so a nested definition label shows.
const CONTAINED_PREFIX =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])|\[\^(?:[^ \t\n\r\\[\]]|\\[^\r\n])+\]:))*[ \t]*/;
const containedContent = (line: string) => line.slice(CONTAINED_PREFIX.exec(line)![0].length);
// What could end or decode differently in an angle-bracket destination or a quoted title.
const DEFINITION_LITERAL_ESCAPES = /[\\<>"&]/g;
const escapeDefinitionLiteral = (value: string) =>
  value.replace(DEFINITION_LITERAL_ESCAPES, "\\$&").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");

/**
 * Clears the body-line marks of closed fences written directly in a quote, in the block around
 * `fenceLine`. Leaves every mark alone when a fence there has unclear limits. Returns the block's end.
 */
function clearQuotedFences(lines: readonly string[], fenceLine: number, isBodyLine: Uint8Array) {
  let line = fenceLine;
  while (line > 0 && !BLANK_LINE.test(lines[line - 1]!)) line--;
  const fences: Array<readonly [start: number, end: number]> = [];
  let marker = "";
  let opener = 0;
  let unsure = false;
  for (; line < lines.length && !BLANK_LINE.test(lines[line]!); line++) {
    const quoted = lines[line]!.startsWith(">");
    const content = lines[line]!.replace(/^> ?/, "");
    if (marker) {
      const closer = QUOTED_FENCE_CLOSE.exec(content)?.[1];
      // Leaving the quote ends its fence, and a tab's width decides whether a line closes one.
      unsure ||= !quoted || /^ *\t[ \t]*(?:```|~~~)/.test(content);
      if (closer?.startsWith(marker)) {
        fences.push([opener, line + 1]);
        marker = "";
      }
    } else {
      // At the quote's own margin a fence ends any list or inner quote before it.
      marker = (quoted && /^[`~]/.test(content) && FENCE_OPEN.exec(content)?.[1]) || "";
      opener = line;
      unsure ||=
        !marker && (/```|~~~/.test(content) || (quoted ? QUOTED_UNSURE : /^ +>/).test(content));
    }
  }
  if (!unsure && !marker) for (const [from, to] of fences) isBodyLine.fill(0, from, to);
  return line;
}

/** Link definitions nested in quotes, lists or footnotes, rebuilt without their container markers. */
function readContainedLinks(lines: readonly string[], start: number) {
  const found = new Map<
    number,
    { text: string; identifier: string; end: number; title: boolean }
  >();
  let tree;
  try {
    tree = parseMarkdownWithMath(lines.join("\n"));
  } catch {
    // Deeply nested containers can exhaust the parser's stack.
    return;
  }
  const pending: Array<readonly [node: RootContent, contained: boolean]> = tree.children.map(
    (node) => [node, false],
  );
  for (const [node, contained] of pending) {
    if (contained && node.type === "definition" && node.position) {
      const title = node.title == null ? "" : ` "${escapeDefinitionLiteral(node.title)}"`;
      found.set(start + node.position.start.line - 1, {
        // The identifier keeps the label's escapes, so it reads back as the same label.
        text: `[${node.identifier}]: <${escapeDefinitionLiteral(node.url)}>${title}`,
        identifier: node.identifier,
        end: start + node.position.end.line - 1,
        title: node.title != null,
      });
    } else if ("children" in node) {
      const containsChildren =
        contained ||
        node.type === "blockquote" ||
        node.type === "list" ||
        node.type === "footnoteDefinition";
      for (const child of node.children) pending.push([child, containsChildren]);
    }
  }
  return found;
}

const URI_AUTOLINK = /<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\x00-\x20\x7f<>]*>/y;
const TABLE_EMAIL_AUTOLINK =
  /<[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*>/y;
const TABLE_HTML_OPEN_TAG =
  /<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>/y;
const TABLE_HTML_CLOSE_TAG = /<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>/y;
const TABLE_HTML_DECLARATION = /<![A-Za-z][^>]*>/y;
const INLINE_HTML_SPANS = [
  ["<!--", "-->"],
  ["<?", "?>"],
  ["<![CDATA[", "]]>"],
] as const;

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isDollarMathCloser(
  before: string | undefined,
  after: string | undefined,
  openWhitespace: boolean,
): boolean {
  if (before === "\r" || before === "\n") return false;
  if (isAsciiDigit(after)) return false;
  if (
    before === "," &&
    !openWhitespace &&
    after !== undefined &&
    !" \t\r\n.,;:)]}".includes(after)
  ) {
    return false;
  }
  const closeWhitespace = before === " " || before === "\t" || (before === "," && openWhitespace);
  return openWhitespace === closeWhitespace;
}

function matchStickyAt(pattern: RegExp, text: string, start: number): number {
  pattern.lastIndex = start;
  return pattern.exec(text) ? pattern.lastIndex : -1;
}

function tableLinkResourceEnd(text: string, parenStart: number, lastCloseParen: number): number {
  let j = parenStart + 1;
  while (text[j] === " " || text[j] === "\t") j++;
  if (text[j] === ")") return j;
  if (j > lastCloseParen) return -1;
  if (text[j] === "<") {
    for (j++; j < text.length && text[j] !== ">"; j++) {
      if (text[j] === "<") return -1;
      if (text[j] === "\\") j++;
    }
    if (text[j] !== ">") return -1;
    j++;
  } else {
    let parens = 0;
    for (; j < text.length; j++) {
      const c = text[j]!;
      if (c === "\\") {
        j++;
        continue;
      }
      if (c === "(") {
        if (++parens > 32) return -1;
        continue;
      }
      if (c === ")") {
        if (parens === 0) break;
        parens--;
        continue;
      }
      if (c === " " || c === "\t") break;
      if (c < " ") return -1;
    }
    if (parens !== 0) return -1;
  }
  const spaceStart = j;
  while (text[j] === " " || text[j] === "\t") j++;
  if (text[j] === ")") return j;
  if (j === spaceStart) return -1;
  const quote = text[j];
  if (quote !== '"' && quote !== "'" && quote !== "(") return -1;
  const closeQuote = quote === "(" ? ")" : quote;
  for (j++; j < text.length && text[j] !== closeQuote; j++) {
    if (text[j] === "\\") j++;
    else if (quote === "(" && text[j] === "(") return -1;
  }
  if (text[j] !== closeQuote) return -1;
  j++;
  while (text[j] === " " || text[j] === "\t") j++;
  return text[j] === ")" ? j : -1;
}

interface TableMathScanState {
  readonly unclosedDollarRuns: Set<number>;
  parenFailedUntil: number;
  bracketFailedUntil: number;
}

function matchTexMathEnd(
  text: string,
  start: number,
  next: "(" | "[",
  state: Pick<TableMathScanState, "parenFailedUntil" | "bracketFailedUntil">,
): number {
  if (next === "(" ? start < state.parenFailedUntil : start < state.bracketFailedUntil) {
    return -1;
  }
  const closeChar = next === "(" ? ")" : "]";
  let j = start + 2;
  for (; j < text.length; j++) {
    if (text[j] === "`") break;
    if (text[j] === "\\") {
      if (text[j + 1] === closeChar) return j + 1;
      if (text[j + 1] === "\\") j++;
    }
  }
  if (next === "(") state.parenFailedUntil = j;
  else state.bracketFailedUntil = j;
  return -1;
}

function matchTableDollarMathEnd(
  text: string,
  start: number,
  run: number,
  state: TableMathScanState,
): number {
  if (state.unclosedDollarRuns.has(run)) return -1;
  const next = text[start + run];
  if (next === undefined) return -1;
  const openWhitespace = next === " " || next === "\t" || next === ",";
  if (run === 1 && openWhitespace) return -1;
  let j = start + run;
  for (; j < text.length; j++) {
    if (text[j] === "`" || text.startsWith("://", j)) return -1;
    if (text[j] === "\\" && (text[j + 1] === "\\" || text[j + 1] === "$")) {
      j++;
      continue;
    }
    if (text[j] === "$") {
      let endRun = 1;
      while (text[j + endRun] === "$") endRun++;
      if (endRun === run) {
        return isDollarMathCloser(text[j - 1], text[j + endRun], openWhitespace)
          ? j + endRun - 1
          : -1;
      }
      j += endRun - 1;
    }
  }
  state.unclosedDollarRuns.add(run);
  return -1;
}

/** Ranges on a table row where inline parsing (`codeText`, `resource`, `autolink`, `htmlText`) suppresses math. */
function findTableRowLiteralRanges(text: string): ReadonlyArray<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  const unclosedBackticks = new Set<number>();
  const mathState: TableMathScanState = {
    unclosedDollarRuns: new Set(),
    parenFailedUntil: 0,
    bracketFailedUntil: 0,
  };
  const lastCloseParen = text.lastIndexOf(")");
  const lastCloseAngle = text.lastIndexOf(">");
  let openBrackets = 0;
  let unclosedComment = false;
  let unclosedPi = false;
  let unclosedCdata = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === "(" || next === "[") {
        const closed = matchTexMathEnd(text, i, next, mathState);
        if (closed !== -1) {
          i = closed;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === "$") {
      let run = 1;
      while (text[i + run] === "$") run++;
      const closed = matchTableDollarMathEnd(text, i, run, mathState);
      i = closed !== -1 ? closed : i + run - 1;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks++;
      if (!unclosedBackticks.has(ticks)) {
        let j = i + ticks;
        let closed = -1;
        while (j < text.length) {
          if (text[j] === "`") {
            let run = 1;
            while (text[j + run] === "`") run++;
            if (run === ticks) {
              closed = j + run;
              break;
            }
            j += run;
            continue;
          }
          j++;
        }
        if (closed !== -1) {
          ranges.push([i, closed]);
          i = closed - 1;
          continue;
        }
        unclosedBackticks.add(ticks);
      }
      i += ticks - 1;
      continue;
    }
    if (ch === "<") {
      let end = -1;
      if (text.startsWith("<!--", i)) {
        if (!unclosedComment) {
          const close = text.indexOf("-->", i + 2);
          if (close !== -1) end = close + 3;
          else unclosedComment = true;
        }
      } else if (text.startsWith("<?", i)) {
        if (!unclosedPi) {
          const close = text.indexOf("?>", i + 2);
          if (close !== -1) end = close + 2;
          else unclosedPi = true;
        }
      } else if (text.startsWith("<![CDATA[", i)) {
        if (!unclosedCdata) {
          const close = text.indexOf("]]>", i + 9);
          if (close !== -1) end = close + 3;
          else unclosedCdata = true;
        }
      } else {
        end = matchStickyAt(URI_AUTOLINK, text, i);
        if (end === -1) end = matchStickyAt(TABLE_EMAIL_AUTOLINK, text, i);
        if (end === -1) end = matchStickyAt(TABLE_HTML_OPEN_TAG, text, i);
        if (end === -1) end = matchStickyAt(TABLE_HTML_CLOSE_TAG, text, i);
        if (end === -1 && i < lastCloseAngle) {
          end = matchStickyAt(TABLE_HTML_DECLARATION, text, i);
        }
      }
      if (end !== -1) {
        ranges.push([i, end]);
        i = end - 1;
        continue;
      }
    }
    if (ch === "[") openBrackets++;
    else if (ch === "]" && openBrackets > 0) {
      openBrackets--;
      if (text[i + 1] === "(") {
        const end = tableLinkResourceEnd(text, i + 1, lastCloseParen);
        if (end !== -1) {
          ranges.push([i + 1, end + 1]);
          i = end;
        }
      }
    }
  }
  return ranges;
}

function splitTableCells(line: string, math: boolean): string[] {
  const trimmed = line.replace(/^[ \t]+|(?<![ \t\r])[ \t\r]+$/g, "");
  const cells =
    trimmed.includes("\\") || (math && trimmed.includes("$"))
      ? scanTableCells(trimmed, math)
      : trimmed.split("|");
  return cells.slice(cells[0] === "" ? 1 : 0, cells.at(-1) === "" ? -1 : cells.length);
}

function scanTableCells(trimmed: string, math: boolean): string[] {
  const cells: string[] = [];
  let cellStart = 0;
  const mathState: TableMathScanState = {
    unclosedDollarRuns: new Set(),
    parenFailedUntil: 0,
    bracketFailedUntil: 0,
  };
  let literalRanges: ReadonlyArray<readonly [number, number]> | undefined;
  let literalCursor = 0;
  const isInLiteralRange = (pos: number) => {
    literalRanges ??= findTableRowLiteralRanges(trimmed);
    while (literalCursor < literalRanges.length && literalRanges[literalCursor]![1] <= pos) {
      literalCursor++;
    }
    return literalCursor < literalRanges.length && literalRanges[literalCursor]![0] <= pos;
  };
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\") {
      const next = trimmed[i + 1];
      if (math && (next === "(" || next === "[") && !isInLiteralRange(i)) {
        const closed = matchTexMathEnd(trimmed, i, next, mathState);
        if (closed !== -1) {
          i = closed;
          continue;
        }
      }
      i++;
      continue;
    }
    if (math && ch === "$") {
      let run = 1;
      while (trimmed[i + run] === "$") run++;
      if (!isInLiteralRange(i)) {
        const closed = matchTableDollarMathEnd(trimmed, i, run, mathState);
        if (closed !== -1) {
          i = closed;
          continue;
        }
      }
      i += run - 1;
      continue;
    }
    if (ch === "|") {
      cells.push(trimmed.slice(cellStart, i));
      cellStart = i + 1;
    }
  }
  cells.push(trimmed.slice(cellStart));
  return cells;
}

function indexDollarMathClosers(text: string, singleLine: boolean): ReadonlyMap<number, number> {
  // A failed closer can still open math. Index the next run of each width before a barrier.
  const closers = new Map<number, number>();
  const previousRuns = new Map<number, number>();
  for (const { 0: marker, index } of text.matchAll(/\r\n?|\n|`|:\/\/|\\[^\r\n`:]|\$+/g)) {
    if (marker[0] === "$") {
      const previous = previousRuns.get(marker.length);
      if (previous !== undefined) closers.set(previous, index);
      previousRuns.set(marker.length, index);
    } else if (marker[0] === "\r" || marker[0] === "\n") {
      if (singleLine) previousRuns.clear();
      else previousRuns.delete(1);
    } else if (marker[0] !== "\\") {
      previousRuns.clear();
    }
  }
  return closers;
}

const QUOTE_BOUNDARY = /\n {0,3}>/;
const IMAGE_REF_LABEL = /\[((?:[^\\[\]]|\\[^\r\n]|\\(?=[\r\n])){1,999})\]/y;

/** Finds matching footnote references in body prose, skipping escapes, code spans, inline math, raw HTML (tags, comments, processing instructions, CDATA, declarations), link destinations, image alt text, and URI autolinks. */
function extractFootnoteRefs(
  text: string,
  definedKeys: ReadonlySet<string>,
  definedLinkIds: ReadonlySet<string>,
  math: boolean,
  tableCell = false,
): string[] {
  if (!text.includes("[^")) return [];
  const refs: string[] = [];
  let dollarMathClosers: ReadonlyMap<number, number> | undefined;
  let texMathState: Pick<TableMathScanState, "parenFailedUntil" | "bracketFailedUntil"> | undefined;
  const unclosedHtmlOpeners = new Set<string>();
  let lastCloseAngle: number | undefined;
  // Unmatched openers: -1 for `[`, or `refs.length` at `![` so a valid image drops its alt's refs.
  const openBrackets: number[] = [];
  let imageBracket = -1;
  // Openers below this depth sit before a quote boundary, so they cannot be images.
  let boundaryDepth = 0;
  let scanLink: ReturnType<typeof markdownLinkDestinationScanner> | undefined;
  const linkEnd = (at: number) => {
    const dst = text[at] === "(" && (scanLink ??= markdownLinkDestinationScanner(text))(at);
    return dst && (text[dst.hrefStart] !== "<" || text.slice(dst.hrefStart, dst.hrefEnd) === "<>")
      ? dst.end - 1
      : -1;
  };
  const imageEnd = (at: number) => {
    const end = linkEnd(at);
    if (end !== -1) return QUOTE_BOUNDARY.test(text.slice(at, end)) ? -1 : end;
    if (text[at] !== "[") return -1;
    IMAGE_REF_LABEL.lastIndex = at;
    const label = IMAGE_REF_LABEL.exec(text)?.[1];
    return label &&
      label.length <= LINK_LABEL_MAX_CHARS &&
      !QUOTE_BOUNDARY.test(label) &&
      definedLinkIds.has(footnoteLabelKey(label).toLowerCase())
      ? IMAGE_REF_LABEL.lastIndex - 1
      : -1;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      if (QUOTE_BOUNDARY.test(text.slice(i, i + 5))) boundaryDepth = openBrackets.length;
      continue;
    }
    if (ch === "\\") {
      const next = text[i + 1];
      if (math && (next === "(" || next === "[")) {
        texMathState ??= { parenFailedUntil: 0, bracketFailedUntil: 0 };
        const end = matchTexMathEnd(text, i, next, texMathState);
        if (end !== -1) {
          i = end;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks++;
      let j = i + ticks;
      let closed = -1;
      while (j < text.length) {
        if (text[j] === "`") {
          let run = 1;
          while (text[j + run] === "`") run++;
          if (run === ticks) {
            closed = j + run - 1;
            break;
          }
          j += run;
          continue;
        }
        j++;
      }
      if (closed !== -1) i = closed;
      else i += ticks - 1;
      continue;
    }
    if (math && ch === "$") {
      let run = 1;
      while (text[i + run] === "$") run++;
      const next = text[i + run];
      const openWhitespace = next === " " || next === "\t" || next === ",";
      if (next !== "\r" && next !== "\n" && (run > 1 || !openWhitespace)) {
        dollarMathClosers ??= indexDollarMathClosers(text, tableCell);
        const closer = dollarMathClosers.get(i);
        if (
          closer !== undefined &&
          isDollarMathCloser(text[closer - 1], text[closer + run], openWhitespace)
        ) {
          i = closer;
        }
      }
      i += run - 1;
      continue;
    }
    if (ch === "<") {
      let end = matchStickyAt(URI_AUTOLINK, text, i);
      if (end === -1) end = matchStickyAt(INLINE_HTML_TAG, text, i);
      if (end !== -1) {
        i = end - 1;
        continue;
      }
      const span = INLINE_HTML_SPANS.find(([open]) => text.startsWith(open, i));
      if (span && !unclosedHtmlOpeners.has(span[0])) {
        const close = text.indexOf(span[1], i + 2);
        if (close !== -1) {
          i = close + span[1].length - 1;
          continue;
        }
        unclosedHtmlOpeners.add(span[0]);
      }
      if (!span && i < (lastCloseAngle ??= text.lastIndexOf(">"))) {
        end = matchStickyAt(TABLE_HTML_DECLARATION, text, i);
        if (end !== -1) {
          i = end - 1;
          continue;
        }
      }
    }
    if (ch === "!" && text[i + 1] === "[") {
      if (text[i + 2] === "^") {
        imageBracket = i + 1;
      } else {
        openBrackets.push(refs.length);
        i++;
        continue;
      }
    }
    if (ch === "[" && text[i + 1] !== "^") openBrackets.push(-1);
    if (ch === "]" && openBrackets.length > 0) {
      const opener = openBrackets.pop()!;
      const refStart = openBrackets.length < boundaryDepth ? -1 : opener;
      boundaryDepth = Math.min(boundaryDepth, openBrackets.length);
      const end = refStart >= 0 ? imageEnd(i + 1) : linkEnd(i + 1);
      if (end !== -1) {
        if (refStart >= 0) refs.length = refStart;
        i = end;
        continue;
      }
    }
    if (ch === "[" && text[i + 1] === "^") {
      let j = i + 2;
      while (j < text.length) {
        const c = text[j]!;
        if (c === "\\") {
          const next = text[j + 1];
          if (next === undefined || next === "\n" || next === "\r") break;
          j += 2;
          continue;
        }
        if (c === "]" || c === "[" || /[ \t\n\r]/.test(c)) break;
        j++;
      }
      const label = j > i + 2 && text[j] === "]" ? text.slice(i + 2, j) : undefined;
      const isImage = i === imageBracket;
      if (
        label !== undefined &&
        definedKeys.has(footnoteLabelKey(label)) &&
        !(isImage && imageEnd(j + 1) !== -1)
      ) {
        refs.push(label);
        i = j;
      } else {
        openBrackets.push(isImage ? refs.length : -1);
      }
    }
  }
  return refs;
}

export interface MarkdownFootnotes {
  /** One-line stub definitions (`[^id]: .`) so body chunks resolve footnote references. */
  readonly stubs: string;
  /** Real footnote definitions in document order for the trailing footnotes section. */
  readonly definitions: string;
  /** Where each of `definitions` sits in the file, so edits made in the section reach the file. */
  readonly definitionSpans: readonly (readonly [offset: number, length: number])[];
  /** Referenced footnote labels in document order for each chunk (empty when a chunk has none). */
  readonly chunkRefs: readonly (readonly string[])[];
}

export interface SplitMarkdown {
  readonly chunks: readonly MarkdownChunk[];
  readonly definitions: string;
  readonly footnotes?: MarkdownFootnotes | undefined;
}

/**
 * Cuts Markdown into pieces of roughly `targetChars` at column-0 headings or paragraphs that start
 * a top-level block, and between the rows of a table too long to render. Leading frontmatter stays
 * in the first piece. Link and footnote definitions are collected so references resolve across
 * pieces; duplicate heading slugs still restart per piece.
 */
export function splitMarkdown(
  text: string,
  targetChars = CHUNK_TARGET_CHARS,
  // Match the renderer: with math off, `$…$` and `\(…\)` are text and their footnotes render.
  // Web renders with remark-math, so it parses HTML flow with math too; mobile's md4c renderer does not.
  // A client that cannot join a table's pieces leaves out `tablePieceChars`, for as few as possible.
  {
    math = true,
    mathHtmlBlocks = false,
    tablePieceChars = LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  }: {
    readonly math?: boolean;
    readonly mathHtmlBlocks?: boolean;
    readonly tablePieceChars?: number;
  } = {},
): SplitMarkdown {
  return splitMarkdownBlocks(text, targetChars, undefined, math, mathHtmlBlocks, tablePieceChars);
}

function splitMarkdownBlocks(
  text: string,
  targetChars: number,
  knownLines?: Map<number, FlowLineKind>,
  math = true,
  mathHtmlBlocks = false,
  tablePieceChars = LARGE_MARKDOWN_CHUNK_MAX_CHARS,
): SplitMarkdown {
  const mayHaveFootnotes = text.includes("[^") && text.includes("]:");
  const chunks: MarkdownChunk[] = [];
  const chunkLineRanges: Array<readonly [start: number, end: number]> = [];
  const definitions: string[] = [];
  const omittedDefinitions = new Set<string>();
  const capturedFootnoteKeys = new Set<string>();
  const seenFootnoteKeys = new Set<string>();
  const capturedFootnoteLabels: string[] = [];
  const footnoteDefs: string[] = [];
  const footnoteDefSpans: (readonly [offset: number, length: number])[] = [];
  let activeFootnoteOffset = 0;
  let chunkStartLine = 0;
  let first = true;
  let closes: ((line: string) => boolean) | null = null;
  let displayMathStart = -1;
  let ambiguousHtml = false;
  let blockIndent = 0;
  let afterBlankLine = false;
  let definitionEnd = -1;
  let pendingDefinitions: ReturnType<typeof readLinkDefinitions> | undefined;
  let afterHeading = false;
  // Indented code holds literal `[^x]`; an indented line under a list item continues the item.
  let inIndentedCode = false;
  let inList = false;
  let openedStandaloneBlock = false;
  // The outermost list item's content column; a line indented less is outside every item.
  let listContentIndent = Infinity;
  const nestedListIndents: number[] = [];
  let emptyListItem = false;
  let paragraphOpen = false;
  let inTable = false;
  let table = { startLine: 0, endLine: 0, cutLines: [] as number[], isCut: false };
  // By the index of the piece that a cut between rows ends.
  const tableCuts = new Map<number, typeof table>();
  let previousIndent = 0;
  // Prose after a quote line may be its lazy continuation, which an underline cannot end.
  let afterQuote = false;
  // A quoted heading, break or fence leaves no paragraph for the next line to continue.
  let afterClosedQuoteLeaf = false;
  // The quote depth of the previous line when it was quoted paragraph text a setext underline can end.
  let afterQuotedTextDepth = 0;
  // List items inside a quote own its later lines, so their underlines are not quoted headings.
  let afterQuotedList = false;
  // A quoted paragraph that opens with a link definition never becomes setext heading content.
  let afterQuotedDefinition = false;
  // A `$$` inside a quoted fence is code; a shallower quote line ends the fence with its quote.
  let quotedFence: { marker: string; depth: number } | undefined;
  const quotedFenceLines: number[] = [];
  // Remark-math's quoted `$$` can turn the quoted lines after it into paragraph text.
  let quotedMath = false;
  // Quote depth of the bare `$$` that opened display math, or -1 after a `$$` line this scan cannot pair.
  let quotedMathDepth = 0;
  let openedDollarMath = false;
  // Set once the renderer may disagree about which `$$` is open; no later math then ends a block.
  let mathOutOfSync = false;
  let definitionChars = 0;
  let footnoteChars = 0;
  let footnoteCapExceeded = false;
  let openWrappers = 0;
  // The content column of the list item whose HTML block opened last, and the count before it.
  let itemHtmlIndent = 0;
  let wrappersBeforeItemHtml = 0;
  let heldCut = 0;
  let inFootnoteDef = false;
  let activeFootnoteLabel: string | null = null;
  let activeFootnoteLines: string[] | null = null;
  // A definition inside a quote or list ends where the parser ends it, as their content can be any block.
  let containedFootnoteEnd = -1;
  let containedFootnotes = new Map<number, number>();
  let containedFootnotesParsedThrough = -1;
  let containedFootnotesSkipped = false;
  let containedLinks = new Map<number, { text?: string; identifier: string }>();
  let containedLinksParsedThrough = -1;
  // No quote or list started before this line is still open.
  let containerBoundary = 0;
  // Content column of a list item whose fence closed, so its later lines stay in one container.
  let closedListFenceIndent = 0;
  let pendingFootnoteBlanks: string[] = [];
  let footnoteParagraphOpen = false;

  const finishFootnoteDef = () => {
    if (activeFootnoteLabel !== null && activeFootnoteLines !== null) {
      const block = activeFootnoteLines.join("\n").trimEnd();
      if (footnoteChars + block.length < SHARED_FOOTNOTES_MAX_CHARS) {
        capturedFootnoteKeys.add(footnoteLabelKey(activeFootnoteLabel));
        capturedFootnoteLabels.push(activeFootnoteLabel);
        footnoteDefs.push(block);
        footnoteDefSpans.push([activeFootnoteOffset, block.length]);
        footnoteChars += block.length + 2;
      } else {
        footnoteCapExceeded = true;
      }
    }
    inFootnoteDef = false;
    activeFootnoteLabel = null;
    activeFootnoteLines = null;
    pendingFootnoteBlanks = [];
  };

  const sharedIdentifiers = new Set<string>();
  // Later copies of a label cannot change where its references go, so only the first is shared.
  const shareDefinition = (definition: { text?: string; identifier: string }) => {
    if (sharedIdentifiers.has(definition.identifier)) return;
    if (omittedDefinitions.has(definition.identifier)) return;
    if (
      definition.text !== undefined &&
      definitionChars + definition.text.length < SHARED_DEFINITIONS_MAX_CHARS
    ) {
      sharedIdentifiers.add(definition.identifier);
      definitions.push(definition.text);
      definitionChars += definition.text.length + 1;
    } else {
      omittedDefinitions.add(definition.identifier);
    }
  };

  const sourceLines: string[] = [];
  const lineStarts: number[] = [];
  for (let start = 0; start <= text.length;) {
    const end = nextLineBreak(text, start);
    sourceLines.push(text.slice(start, end));
    lineStarts.push(start);
    start = end + 1;
  }
  // Slices the source so each piece keeps its own line endings and the break after it.
  const flush = (endLine: number) => {
    const from = lineStarts[chunkStartLine]!;
    const to = endLine < sourceLines.length ? lineStarts[endLine]! - 1 : text.length;
    const separator = text[to];
    const chunk = { text: text.slice(from, to), lines: endLine - chunkStartLine };
    chunks.push(separator === "\n" || separator === "\r" ? { ...chunk, separator } : chunk);
    if (mayHaveFootnotes) chunkLineRanges.push([chunkStartLine, endLine]);
    chunkStartLine = endLine;
    heldCut = 0;
  };

  // 0 not prose, 1 paragraph text, 2 heading or break, 3 list item or quote opener, 4 table row.
  const isBodyLine = mayHaveFootnotes ? new Uint8Array(sourceLines.length) : null;

  let flowStart = 0;
  let parsedThrough = 0;
  let htmlStarts: Set<number> | undefined;
  let flowDefinitions: Set<number> | undefined;
  let parseBudget = HTML_PARSE_BUDGET_CHARS;
  let afterClosedBlock = false;
  let afterPlainProse = false;
  const resetFlow = (start: number, closesContainers = true) => {
    if (closesContainers) {
      containerBoundary = start;
      closedListFenceIndent = 0;
    }
    flowStart = start;
    parsedThrough = start;
    htmlStarts = undefined;
    flowDefinitions = undefined;
  };
  // Ends a container's lines; past `capFrom` plus the cap, `capped` says a line was left out.
  const containerEnd = (from: number, capFrom: number) => {
    let end = from + 1;
    while (end < sourceLines.length) {
      let next = end;
      while (next < sourceLines.length && BLANK_LINE.test(sourceLines[next]!)) next++;
      const nextLine = sourceLines[next];
      if (nextLine === undefined) break;
      if (next === end) {
        if (
          !CONTAINER_MARKERS.test(nextLine) &&
          !INLINE_MATH_LINE.test(nextLine) &&
          opensNonParagraph(nextLine, math)
        )
          break;
      } else if (!(CONTAINER_MARKERS.test(nextLine) || /^[ \t]/.test(nextLine))) {
        // After blank lines only indented or container lines can continue it.
        break;
      }
      if (lineStarts[next]! + nextLine.length - lineStarts[capFrom]! > SHARED_FOOTNOTES_MAX_CHARS) {
        return { end, capped: next === end };
      }
      end = next + 1;
    }
    return { end, capped: false };
  };
  // Definitions nested in containers are found by parsing the container, as the line scan cannot.
  const shareContainedLinkAt = (lineIndex: number, mayParse: boolean) => {
    const line = sourceLines[lineIndex]!;
    if (
      mayParse &&
      lineIndex > containedLinksParsedThrough &&
      definitionChars < SHARED_DEFINITIONS_MAX_CHARS &&
      line.includes("[") &&
      !LINK_DEFINITION_START.test(line) &&
      CONTAINED_PREFIX.exec(line)![0].length > 0
    ) {
      const label = definitionLabel(sourceLines, lineIndex, containedContent);
      if (label !== undefined) {
        containedLinksParsedThrough = lineIndex;
        containedLinks = new Map();
        const start = containerBoundary;
        const { end, capped } = containerEnd(lineIndex, start);
        // Past the cap the container's start is unknown, so its definitions stay local.
        const found =
          lineStarts[lineIndex]! - lineStarts[start]! > SHARED_FOOTNOTES_MAX_CHARS
            ? undefined
            : readContainedLinks(sourceLines.slice(start, end), start);
        for (const [first, definition] of found ?? []) {
          // A cut window may have left out the title on the line after the definition.
          const complete =
            !capped ||
            definition.title ||
            !LINK_TITLE_START.test(containedContent(sourceLines[definition.end + 1] ?? ""));
          containedLinks.set(first, complete ? definition : { identifier: definition.identifier });
        }
        if (found) containedLinksParsedThrough = Math.max(lineIndex, capped ? end - 2 : end - 1);
        if (!found?.has(lineIndex) && (capped || !found)) {
          // Unknown here, so a later copy of the label must not be shared in its place.
          containedLinks.set(lineIndex, { identifier: footnoteLabelKey(label).toLowerCase() });
        }
      }
    }
    const link = containedLinks.get(lineIndex);
    if (link) shareDefinition(link);
  };
  for (const [lineIndex, sourceLine] of sourceLines.entries()) {
    const line = knownLines && first ? sourceLine.replace(/^\uFEFF/, "") : sourceLine;
    const chars = lineStarts[lineIndex]! - lineStarts[chunkStartLine]!;
    const blank = BLANK_LINE.test(line);
    let whitespaceEnd = 0;
    for (let code = line.charCodeAt(0); code === 32 || code === 9;) {
      code = line.charCodeAt(++whitespaceEnd);
    }
    const whitespace = line.slice(0, whitespaceEnd);
    const lineMarker = markerAfterIndent(line);
    const atxHeading = lineMarker === "#" && ATX_HEADING.test(line);
    const thematicBreak = THEMATIC_MARKERS.has(lineMarker) && THEMATIC_BREAK.test(line);
    const quoteLine = lineMarker === ">";
    const indent = indentationColumn(whitespace);
    const afterEmptyListItem =
      emptyListItem && !blank && indent < (nestedListIndents.at(-1) ?? listContentIndent);
    if (emptyListItem) {
      const itemIndent = nestedListIndents.at(-1) ?? listContentIndent;
      if (blank || indent < itemIndent) {
        if (nestedListIndents.length) nestedListIndents.pop();
        else listContentIndent = Infinity;
      }
      emptyListItem = false;
    }
    const continued = whitespace.includes("\t")
      ? " ".repeat(indent) + line.slice(whitespace.length)
      : line;
    // A wrapper the item's HTML left open ends with the item. Past a blank line or out of the
    // HTML block itself, an outdented line cannot be the item's lazy text.
    if (
      itemHtmlIndent &&
      !blank &&
      indent < itemHtmlIndent &&
      (afterBlankLine || closes === closesAtBlankLine)
    ) {
      openWrappers = Math.min(openWrappers, wrappersBeforeItemHtml);
      itemHtmlIndent = 0;
    }
    if (closes && blockIndent && !blank && indent < blockIndent) {
      closes = null;
      displayMathStart = -1;
      blockIndent = 0;
      afterHeading = true;
      resetFlow(lineIndex);
    }
    const dedented = indent < listContentIndent;
    let handledAsFootnote = false;
    let skippedContainedFootnote = false;
    let interruptedFootnote = false;
    let closedBlock = false;
    let plainProse = false;
    let closedQuoteLeaf = false;
    let closesQuotedMath = false;
    let quotedTextDepth = 0;
    let quotedList = false;
    let quotedDefinition = false;
    let setextHeading = false;

    // A block at the margin after a blank line closes every quote and list.
    // The first line may have lost a BOM, so test the raw line before the second.
    if (
      lineIndex > 0 &&
      (knownLines && lineIndex === 1 ? BLANK_LINE.test(sourceLines[0]!) : afterBlankLine) &&
      /^[^\s>]/.test(line) &&
      !CONTAINER_MARKERS.test(line)
    ) {
      containerBoundary = lineIndex;
      closedListFenceIndent = 0;
    } else if (closedListFenceIndent > 0 && !blank && indent < closedListFenceIndent) {
      // An outdented block has left the item; a closed fence leaves no paragraph to continue lazily.
      containerBoundary = lineIndex;
      closedListFenceIndent = 0;
    }
    shareContainedLinkAt(lineIndex, closes === null && lineIndex > definitionEnd);

    if (closes !== null) {
      // After a blank line the lines are separate blocks (code, lists), not one paragraph.
      if (blank) displayMathStart = -1;
      if (closes(continued)) {
        if (
          openedDollarMath &&
          (INLINE_MATH_CLOSE.test(continued) || !DISPLAY_MATH_CLOSE.test(continued))
        ) {
          openedStandaloneBlock = false;
          mathOutOfSync = true;
        }
        if (displayMathStart >= 0 && isBodyLine !== null && INLINE_MATH_CLOSE.test(continued)) {
          for (let i = displayMathStart; i <= lineIndex; i++) {
            const candidate = sourceLines[i]!;
            if (!BLANK_LINE.test(candidate)) {
              isBodyLine[i] = ATX_HEADING.test(candidate) ? 2 : 1;
            }
          }
        }
        // A fence closed inside a list item leaves the item open.
        const itemIndent = blockIndent;
        closes = null;
        displayMathStart = -1;
        blockIndent = 0;
        closedBlock = true;
        resetFlow(lineIndex + 1, itemIndent === 0);
        if (itemIndent > 0) closedListFenceIndent = itemIndent;
      } else if (
        knownLines &&
        !ambiguousHtml &&
        openWrappers === 0 &&
        closes === neverCloses &&
        dedented &&
        !blank
      ) {
        knownLines.set(lineIndex + 1, "indented-code");
      }
    } else if (first && FRONTMATTER_OPEN.test(line) && hasFrontmatterClose(sourceLines)) {
      closes = (next) => {
        openedStandaloneBlock = FRONTMATTER_CLOSE.test(next);
        return openedStandaloneBlock;
      };
    } else if (lineIndex > definitionEnd) {
      if (inFootnoteDef && containedFootnoteEnd >= 0) {
        if (lineIndex <= containedFootnoteEnd) {
          if (activeFootnoteLines !== null) activeFootnoteLines.push(line);
          handledAsFootnote = true;
        } else {
          finishFootnoteDef();
          containedFootnoteEnd = -1;
        }
      } else if (inFootnoteDef) {
        if (blank) {
          pendingFootnoteBlanks.push(line);
          handledAsFootnote = true;
        } else if (pendingFootnoteBlanks.length > 0) {
          if (FOOTNOTE_CONTINUATION_INDENT.test(line)) {
            if (activeFootnoteLines !== null) {
              activeFootnoteLines.push(...pendingFootnoteBlanks, line);
            }
            pendingFootnoteBlanks = [];
            footnoteParagraphOpen = opensFootnoteParagraph(line, math);
            handledAsFootnote = true;
          } else {
            finishFootnoteDef();
            afterBlankLine = true;
          }
        } else if (FOOTNOTE_CONTINUATION_INDENT.test(line)) {
          if (activeFootnoteLines !== null) activeFootnoteLines.push(line);
          footnoteParagraphOpen = opensFootnoteParagraph(line, math);
          handledAsFootnote = true;
        } else if (!interruptsFootnoteDefinition(line, math, footnoteParagraphOpen)) {
          if (activeFootnoteLines !== null) activeFootnoteLines.push(line);
          handledAsFootnote = true;
        } else {
          finishFootnoteDef();
          interruptedFootnote = true;
        }
      }

      if (!handledAsFootnote) {
        if (chars >= WRAPPED_MAX_CHARS) openWrappers = 0;
        const startsDedentedBlock =
          dedented && !blank && (first || afterBlankLine || afterHeading || afterClosedBlock);
        // Outside an open container, four columns at a block boundary start indented code.
        if (
          knownLines &&
          !ambiguousHtml &&
          openWrappers === 0 &&
          indent >= 4 &&
          !blank &&
          (startsDedentedBlock || knownLines.get(lineIndex) === "indented-code")
        ) {
          knownLines.set(lineIndex + 1, "indented-code");
        }
        const cutPoint =
          !ambiguousHtml &&
          (chars >= targetChars || tableCuts.has(chunks.length - 1)) &&
          ((line.startsWith("#") && ATX_HEADING.test(line)) ||
            (afterBlankLine && BLOCK_START.test(line) && !LIST_ITEM.test(line)) ||
            (knownLines !== undefined && chars > 0 && startsDedentedBlock));
        if (cutPoint && openWrappers === 0) flush(lineIndex);
        else if (cutPoint) heldCut = lineIndex;

        if (isBodyLine !== null && !blank) {
          if (!(inList ? BODY_CODE_INDENT : FOOTNOTE_CONTINUATION_INDENT).test(line)) {
            inIndentedCode = false;
            inList = LIST_ITEM_START.test(line) || (inList && !afterBlankLine);
          } else if (!inList && (first || afterBlankLine || afterHeading)) {
            inIndentedCode = true;
          }
        }

        const mayStartFootnote = mayHaveFootnotes && line.includes("[^");
        const containerMarkers = mayStartFootnote ? CONTAINER_MARKERS.exec(line)?.[0] : undefined;
        let fnMatch = mayStartFootnote ? FOOTNOTE_DEFINITION_START.exec(line) : null;
        // A definition indented past three spaces can still open at a wide list item's content column.
        const listedFootnote =
          mayStartFootnote &&
          !fnMatch &&
          !containerMarkers &&
          !dedented &&
          FOOTNOTE_DEFINITION_START.test(line.slice(whitespace.length));
        const containedStart =
          containerMarkers?.length ?? (listedFootnote ? whitespace.length : -1);
        let footnoteLine = line;
        let footnoteOffset = lineStarts[lineIndex]!;
        if (containedStart >= 0 && FOOTNOTE_DEFINITION_START.test(line.slice(containedStart))) {
          if (lineIndex > containedFootnotesParsedThrough) {
            // Parse this container's lines once; past the cap its definitions stay local.
            const { end, capped } = containerEnd(lineIndex, lineIndex);
            const charsFrom = (from: number) =>
              lineStarts[end - 1]! + sourceLines[end - 1]!.length - lineStarts[from]!;
            // The container may continue lines above it, but a long paragraph above cannot be inside it.
            let start = flowStart;
            if (listedFootnote) {
              // The flow restarts after blank lines, so walk back to the item's own lines.
              start = lineIndex;
              while (
                start > 0 &&
                /^(?:[ \t]|\r?$)|^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/.test(sourceLines[start - 1]!) &&
                charsFrom(start - 1) <= SHARED_FOOTNOTES_MAX_CHARS
              ) {
                start--;
              }
            } else if (charsFrom(start) > SHARED_FOOTNOTES_MAX_CHARS) {
              start = lineIndex;
              while (start > flowStart && CONTAINER_MARKERS.test(sourceLines[start - 1]!)) start--;
            }
            containedFootnotesSkipped = capped || charsFrom(start) > SHARED_FOOTNOTES_MAX_CHARS;
            containedFootnotes = containedFootnotesSkipped
              ? new Map()
              : readContainedFootnotes(sourceLines.slice(start, end), start);
            containedFootnotesParsedThrough = end - 1;
          }
          const containedEnd = containedFootnotes.get(lineIndex);
          if (containedEnd !== undefined) {
            fnMatch = FOOTNOTE_DEFINITION_START.exec(line.slice(containedStart));
            containedFootnoteEnd = containedEnd;
            // Rebuild the item around the definition so its later lines keep their meaning.
            // The definition goes on the line after an empty item so its extra indent survives.
            if (listedFootnote) {
              const itemColumn = nestedListIndents.findLast((column) => column <= indent);
              const opener = `${emptyListItemOpener(Math.max(itemColumn ?? listContentIndent, indent - 3))}\n`;
              footnoteLine = opener + " ".repeat(indent) + line.slice(whitespace.length);
              // Shift the span so offsets past the rebuilt indent still map to the file.
              footnoteOffset -= opener.length + indent - whitespace.length;
            }
          }
          skippedContainedFootnote = containedFootnotesSkipped;
        }
        if (fnMatch) {
          const label = fnMatch[1]!;
          const key = footnoteLabelKey(label);
          inFootnoteDef = true;
          footnoteParagraphOpen = opensFootnoteParagraph(
            fnMatch.input.slice(fnMatch[0].length),
            math,
          );
          if (!seenFootnoteKeys.has(key)) {
            seenFootnoteKeys.add(key);
            activeFootnoteLabel = label;
            activeFootnoteLines = [footnoteLine];
            activeFootnoteOffset = footnoteOffset;
          } else {
            activeFootnoteLabel = null;
            activeFootnoteLines = null;
          }
          pendingFootnoteBlanks = [];
          if (dedented) {
            listContentIndent = Infinity;
            nestedListIndents.length = 0;
          }
          paragraphOpen = false;
          afterQuote = false;
          openedStandaloneBlock = false;
          handledAsFootnote = true;
        } else {
          const afterStandaloneBlock = afterHeading && openedStandaloneBlock && dedented;
          // Find the item this line can continue without dropping deeper items on lazy prose.
          let survivingItems = dedented ? 0 : nestedListIndents.length;
          for (let start = 0; start < survivingItems;) {
            const middle = Math.floor((start + survivingItems) / 2);
            if (nestedListIndents[middle]! <= indent) start = middle + 1;
            else survivingItems = middle;
          }
          const contentColumn = dedented
            ? 0
            : (nestedListIndents[survivingItems - 1] ?? listContentIndent);
          const canStartBlock = indent - contentColumn <= 3;
          const content = canStartBlock ? line.slice(whitespaceEnd) : "";
          const staysInContainer =
            listContentIndent === Infinity ||
            (!dedented && survivingItems === nestedListIndents.length);
          const startsTable: boolean =
            !(inTable || afterQuote) &&
            paragraphOpen &&
            staysInContainer &&
            previousIndent - contentColumn <= 3 &&
            (content.includes("|") || content.includes(":")) &&
            TABLE_DELIMITER.test(content) &&
            splitTableCells(sourceLines[lineIndex - 1]!, math).length ===
              splitTableCells(content, math).length;
          const continuesTable: boolean =
            paragraphOpen && staysInContainer && (inTable || startsTable);
          // An underline below a table row or a list item's lazy continuation is just text.
          setextHeading =
            !ambiguousHtml &&
            paragraphOpen &&
            !continuesTable &&
            !afterQuote &&
            listContentIndent === Infinity &&
            SETEXT_UNDERLINE.test(line);
          const item = thematicBreak ? null : LIST_ITEM.exec(content);
          const marker = item?.[1];
          let itemContent = item ? content.slice(item[0].length) : "";
          const itemIsEmpty = item !== null && BLANK_LINE.test(itemContent);
          const opensItem: boolean =
            item !== null &&
            (!paragraphOpen ||
              (dedented && listContentIndent !== Infinity) ||
              survivingItems < nestedListIndents.length ||
              (afterQuote && !quoteLine) ||
              (!itemIsEmpty && (!/^\d/.test(marker!) || /^1[.)]$/.test(marker!))));
          if (
            survivingItems < nestedListIndents.length &&
            !blank &&
            (opensItem || !paragraphOpen || afterBlankLine || opensNonParagraph(content, math))
          ) {
            // Lazy paragraph continuation can be outdented without ending the nested item.
            nestedListIndents.length = survivingItems;
          }
          let startsIndentedCode = false;
          let itemFenceIndent = 0;
          if (item && opensItem) {
            const interruptsProse = paragraphOpen && listContentIndent === Infinity;
            const markerEnd = indent + item[1]!.length;
            const paddedColumn = indentationColumn(item[2]!, markerEnd);
            emptyListItem = itemIsEmpty;
            // Empty items and items starting with indented code use one column of padding.
            startsIndentedCode = paddedColumn - markerEnd > 4;
            const itemIndent = itemIsEmpty || startsIndentedCode ? markerEnd + 1 : paddedColumn;
            if (dedented) {
              listContentIndent = itemIndent;
            } else {
              nestedListIndents.push(itemIndent);
            }
            if (!startsIndentedCode) {
              itemFenceIndent = paddedColumn;
              let nestedMarkerEnd = 0;
              let nestedMarkerColumn = 0;
              for (const [matched, marker, padding] of itemContent.matchAll(NESTED_LIST_MARKER)) {
                // A trailing empty marker stays as paragraph text when the list interrupts prose.
                if (
                  interruptsProse &&
                  BLANK_LINE.test(itemContent.slice(nestedMarkerEnd + matched.length))
                )
                  break;
                nestedMarkerEnd += matched.length;
                nestedMarkerColumn = itemFenceIndent + marker!.length;
                itemFenceIndent = indentationColumn(padding!, nestedMarkerColumn);
                nestedListIndents.push(itemFenceIndent);
              }
              itemContent = itemContent.slice(nestedMarkerEnd);
              if (nestedMarkerEnd && BLANK_LINE.test(itemContent)) {
                emptyListItem = true;
                nestedListIndents[nestedListIndents.length - 1] = nestedMarkerColumn + 1;
              }
            }
          } else if (
            dedented &&
            !blank &&
            (!paragraphOpen ||
              afterBlankLine ||
              afterStandaloneBlock ||
              opensNonParagraph(line, math))
          ) {
            // Dedented prose can still be a lazy continuation until a block boundary.
            listContentIndent = Infinity;
            nestedListIndents.length = 0;
          }
          const fenceIndent = itemFenceIndent || contentColumn;
          const fenceContent = itemFenceIndent
            ? itemContent
            : indent >= fenceIndent
              ? continued.slice(fenceIndent)
              : "";
          const listCloser =
            fenceIndent &&
            CLOSER_MARKERS.has(markerAfterIndent(fenceContent)) &&
            (FENCE_OPEN.test(fenceContent) ||
              TEXT_SPANNING_BLOCKS.some(([open]) => open.test(fenceContent)))
              ? blockCloser(fenceContent, math)
              : null;
          const indentedCode: boolean =
            !canStartBlock &&
            !blank &&
            (continuesTable ||
              (!paragraphOpen &&
                (contentColumn > 0 ||
                  first ||
                  afterBlankLine ||
                  afterHeading ||
                  afterClosedBlock)));
          // Indented code has no closing marker. Reprocess the first dedented line outside it.
          blockIndent = indentedCode ? contentColumn + 4 : listCloser ? fenceIndent : 0;
          // A new item's first line starts a block, so HTML there is a block as on a line of its own.
          // The line lookup parses each piece, and its cuts and parse budget stay as they are.
          const htmlOnMarkerLine =
            !knownLines &&
            itemFenceIndent > 0 &&
            !listCloser &&
            itemContent.startsWith("<") &&
            (HTML_BLOCK_TAG.test(itemContent) || HTML_STANDALONE_TAG.test(itemContent));
          const closer: ReturnType<typeof blockCloser> = indentedCode
            ? neverCloses
            : listCloser
              ? (next: string) => listCloser(next.slice(fenceIndent))
              : htmlOnMarkerLine
                ? closesAtBlankLine
                : blockCloser(line, math);
          // Mobile's renderer reads `$$` lines as paragraph text, and a one-line `$$x$$` is inline math.
          const opensDisplayMath: boolean =
            Boolean(closer) &&
            math &&
            mathHtmlBlocks &&
            (DISPLAY_MATH_OPEN.test(line) || BRACKET_MATH_OPEN.test(line));
          openedDollarMath = opensDisplayMath && DISPLAY_MATH_OPEN.test(line);
          if (
            LONG_MATH_OPEN.test(line) ||
            // Indented math can belong to a list item and end with it, which this scan does not see.
            (opensDisplayMath && line.startsWith(" ")) ||
            (closer === null &&
              DISPLAY_MATH_OPEN.test(line) &&
              !DISPLAY_MATH_CLOSE.test(line) &&
              !INLINE_MATH_LINE.test(line))
          ) {
            mathOutOfSync = true;
          }
          // An undefined closer means this line holds no fence or spanning opener.
          openedStandaloneBlock =
            Boolean(listCloser) ||
            (opensDisplayMath && !mathOutOfSync) ||
            (closer !== undefined &&
              ((FENCE_OPEN.test(line) && (dedented || /^ ?[`~]/.test(line))) ||
                TEXT_SPANNING_BLOCKS.some(([open]) => open.test(line))));
          closes = closer ?? null;
          displayMathStart =
            !indentedCode && !listCloser && closes !== null && DISPLAY_MATH_OPEN.test(line)
              ? lineIndex
              : -1;
          closedBlock = closer === null;
          if (closer === null || setextHeading || atxHeading || thematicBreak) {
            resetFlow(lineIndex + 1);
          } else if (closer === undefined && lineMarker === "<" && HTML_STANDALONE_TAG.test(line)) {
            // Type-7 HTML cannot interrupt prose. Keep ambiguous tags beyond the parse
            // budget with their following lines, as a cut could expose literal HTML as Markdown.
            if (htmlStarts === undefined && lineIndex > flowStart) {
              let end = flowStart;
              let flowChars = 0;
              const maxChars = Math.min(HTML_FLOW_MAX_CHARS, parseBudget);
              for (; end < sourceLines.length; end++) {
                const next = sourceLines[end]!;
                flowChars += next.length + 1;
                if (flowChars > maxChars || BLANK_LINE.test(next)) break;
                // Include the boundary line, which can end a lazy container continuation.
                if (
                  ATX_HEADING.test(next) ||
                  THEMATIC_BREAK.test(next) ||
                  blockCloser(next, math) !== undefined
                ) {
                  end++;
                  break;
                }
              }
              parsedThrough = end;
              htmlStarts = new Set();
              flowDefinitions = new Set();
              if (lineIndex < end) {
                const flowText = sourceLines.slice(flowStart, end).join("\n");
                parseBudget -= flowText.length;
                // Quoted display math can end before a raw HTML line that plain Remark reads as lazy text.
                const flow =
                  mathHtmlBlocks && math
                    ? parseMarkdownWithMath(flowText)
                    : flowParser.parse(flowText);
                for (const node of flow.children) {
                  if (node.type === "html" && node.position) {
                    htmlStarts.add(flowStart + node.position.start.line - 1);
                  }
                }
                const nodes: RootContent[] = [...flow.children];
                for (const node of nodes) {
                  if (node.type === "definition" && node.position) {
                    flowDefinitions.add(flowStart + node.position.start.line - 1);
                  } else if ("children" in node) {
                    nodes.push(...node.children);
                  }
                }
              }
            }
            if (lineIndex === flowStart || htmlStarts?.has(lineIndex)) closes = closesAtBlankLine;
            else if (lineIndex >= parsedThrough) ambiguousHtml = true;
          }
          if (closes === closesAtBlankLine && !knownLines) {
            // An HTML block in a list item also ends where the item does.
            blockIndent = fenceIndent;
            itemHtmlIndent = fenceIndent;
            wrappersBeforeItemHtml = openWrappers;
          }
          if (knownLines && !ambiguousHtml && openWrappers === 0 && dedented && closes === null) {
            // An ordered list can interrupt a paragraph only when it starts at 1.
            if (afterPlainProse && item && !opensItem) {
              knownLines.set(lineIndex + 1, "paragraph");
            }
            if (afterPlainProse && SETEXT_EQUALS.test(line)) closedBlock = true;
            plainProse =
              !item && (startsDedentedBlock || afterPlainProse) && PLAIN_PROSE.test(line);
          }
          let isDefinition = false;
          // A definition cannot interrupt a paragraph, so it follows a blank line, a heading,
          // a closing code fence or frontmatter, or another definition.
          if (
            !ambiguousHtml &&
            (first ||
              afterEmptyListItem ||
              flowDefinitions?.has(lineIndex) ||
              afterBlankLine ||
              lineIndex === definitionEnd + 1 ||
              afterHeading ||
              (afterClosedQuoteLeaf && !quoteLine) ||
              interruptedFootnote)
          ) {
            let definition = pendingDefinitions?.get(lineIndex);
            if (
              !definition &&
              definitionChars < SHARED_DEFINITIONS_MAX_CHARS &&
              hasDefinitionLabel(sourceLines, lineIndex)
            ) {
              pendingDefinitions = readLinkDefinitions(
                sourceLines,
                lineIndex,
                math && mathHtmlBlocks,
              );
              definition = pendingDefinitions.get(lineIndex);
            }
            if (definition) {
              isDefinition = true;
              definitionEnd = definition.end;
              shareDefinition(definition);
            }
          }
          paragraphOpen =
            !blank &&
            !isDefinition &&
            !setextHeading &&
            !(paragraphOpen && !dedented && SETEXT_UNDERLINE.test(content)) &&
            closes === null &&
            (canStartBlock || paragraphOpen) &&
            (item && opensItem
              ? !BLANK_LINE.test(itemContent) &&
                !startsIndentedCode &&
                !opensNonParagraph(itemContent, math)
              : !opensNonParagraph(line, math));
          inTable = continuesTable && paragraphOpen && !item;
          if (startsTable) {
            table = { startLine: lineIndex - 1, endLine: 0, cutLines: [], isCut: false };
          }
          if (inTable) table.endLine = lineIndex + 1;
          if (
            inTable &&
            lineIndex > table.startLine + 2 &&
            !knownLines &&
            !ambiguousHtml &&
            listContentIndent === Infinity
          ) {
            const lineEnd = lineStarts[lineIndex]! + line.length;
            const tableStart = lineStarts[table.startLine]!;
            const pieceStart = table.cutLines.at(-1) ?? table.startLine;
            // Every piece repeats the header, so a table with a huge one stays whole.
            if (
              lineEnd - lineStarts[pieceStart]! > tablePieceChars &&
              lineStarts[table.startLine + 2]! - tableStart <= MARKDOWN_TABLE_PIECE_CHARS
            ) {
              table.cutLines.push(lineIndex);
            }
            // A table that can render whole stays whole, for screen readers, copying and find.
            table.isCut ||= lineEnd - tableStart > LARGE_MARKDOWN_CHUNK_MAX_CHARS;
            if (
              table.startLine > chunkStartLine &&
              lineEnd - lineStarts[chunkStartLine]! > LARGE_MARKDOWN_CHUNK_MAX_CHARS
            ) {
              flush(table.startLine);
              openWrappers = 0;
            }
            if (table.isCut) {
              for (const cutLine of table.cutLines) {
                if (cutLine <= chunkStartLine) continue;
                tableCuts.set(chunks.length, table);
                flush(cutLine);
                openWrappers = 0;
              }
            }
          }
          // Later `>` lines continue the quote's paragraph; only the first one interrupts.
          const opensQuote = quoteLine && !afterQuote;
          afterQuote = quoteLine || (afterQuote && paragraphOpen && !(item && opensItem));
          const quoted = quoteLine ? QUOTE_MARKERS.exec(line)![0] : undefined;
          const quotedContent = quoted === undefined ? "" : line.slice(quoted.length);
          const depth = quoted?.split(">").length ?? 0;
          const inQuotedFence = quotedFence?.depth === depth;
          if (quotedFence?.depth === depth) {
            const closer = QUOTED_FENCE_CLOSE.exec(quotedContent)?.[1];
            if (
              closer !== undefined &&
              closer[0] === quotedFence.marker[0] &&
              closer.length >= quotedFence.marker.length
            ) {
              quotedFence = undefined;
            }
          } else if (quoted === undefined) {
            quotedFence = undefined;
            quotedMath = false;
            quotedMathDepth = 0;
          } else {
            const marker = FENCE_OPEN.exec(quotedContent)?.[1];
            quotedFence = marker === undefined ? undefined : { marker, depth };
            if (quotedFence && isBodyLine && whitespaceEnd === 0) quotedFenceLines.push(lineIndex);
            quotedMath ||= math && DISPLAY_MATH_OPEN.test(quotedContent);
            if (depth < quotedMathDepth) quotedMathDepth = 0;
            if (math && QUOTED_MATH_FENCE.test(quotedContent)) {
              closesQuotedMath = quotedMathDepth > 0;
              if (quotedMathDepth >= 0) quotedMathDepth = closesQuotedMath ? 0 : depth;
            } else if (quotedContent.includes("$$")) {
              quotedMathDepth = -1;
            }
          }
          const quotedProse =
            quoted !== undefined &&
            !inQuotedFence &&
            !quotedMath &&
            !BLANK_LINE.test(quotedContent);
          closedQuoteLeaf =
            quoted !== undefined &&
            !quotedMath &&
            (ATX_HEADING.test(quotedContent) ||
              THEMATIC_BREAK.test(quotedContent) ||
              FENCE_OPEN.test(quotedContent) ||
              (quotedProse &&
                depth === afterQuotedTextDepth &&
                SETEXT_UNDERLINE.test(quotedContent)));
          if (mathHtmlBlocks && closesQuotedMath && !mathOutOfSync) closedQuoteLeaf = true;
          const lazyQuoteLine =
            quoted === undefined &&
            afterQuote &&
            !blank &&
            !LIST_ITEM.test(line) &&
            !opensNonParagraph(line, math);
          quotedList =
            quoted === undefined
              ? lazyQuoteLine && afterQuotedList
              : afterQuotedList || LIST_ITEM.test(quotedContent);
          const quotedParagraphLine =
            quotedProse &&
            !closedQuoteLeaf &&
            !quotedList &&
            (depth === afterQuotedTextDepth || !INDENTED_CODE.test(quotedContent)) &&
            !opensNonParagraph(quotedContent, math);
          quotedDefinition =
            (quotedParagraphLine &&
              (afterQuotedDefinition ||
                (depth !== afterQuotedTextDepth && LINK_DEFINITION_START.test(quotedContent)))) ||
            (lazyQuoteLine && afterQuotedDefinition);
          if (quotedParagraphLine && !quotedDefinition) {
            quotedTextDepth = depth;
          } else if (lazyQuoteLine) {
            quotedTextDepth = afterQuotedTextDepth;
          }
          const containedFootnote =
            listContentIndent !== Infinity &&
            indent >= listContentIndent &&
            FOOTNOTE_DEFINITION_START.test(continued.slice(listContentIndent));
          if (
            isBodyLine !== null &&
            closes === null &&
            !inIndentedCode &&
            !isDefinition &&
            !containedFootnote &&
            !skippedContainedFootnote &&
            !blank &&
            !(quoteLine && QUOTED_BLANK_LINE.test(line)) &&
            (!isSpanningBlockOpen(line, math) || INLINE_MATH_LINE.test(line))
          ) {
            isBodyLine[lineIndex] =
              atxHeading || thematicBreak || setextHeading
                ? 2
                : (item && opensItem) || opensQuote
                  ? 3
                  : 1;
            if (startsTable && isBodyLine[lineIndex - 1] === 1) isBodyLine[lineIndex - 1] = 4;
            if (inTable && isBodyLine[lineIndex - 1] === 4) isBodyLine[lineIndex] = 4;
          }
        }
      }
    }

    if (closes === closesAtBlankLine)
      openWrappers = Math.max(0, openWrappers + openedWrappers(line));
    first = false;
    // A piece too large to render goes back to the last cut a wrapper held.
    if (
      heldCut > chunkStartLine &&
      lineStarts[lineIndex]! + line.length - lineStarts[chunkStartLine]! >
        LARGE_MARKDOWN_CHUNK_MAX_CHARS
    ) {
      flush(heldCut);
      openWrappers = 0;
    }
    afterBlankLine = blank;
    afterClosedBlock = closedBlock;
    afterPlainProse = plainProse;
    previousIndent = indent;
    if (afterBlankLine) {
      ambiguousHtml = false;
      quotedFence = undefined;
      quotedMath = false;
      quotedMathDepth = 0;
      resetFlow(lineIndex + 1, false);
    }
    afterClosedQuoteLeaf = closedQuoteLeaf;
    afterQuotedTextDepth = quotedTextDepth;
    afterQuotedList = quotedList;
    afterQuotedDefinition = quotedDefinition;
    afterHeading =
      !handledAsFootnote &&
      closes === null &&
      (openedStandaloneBlock || setextHeading || atxHeading || thematicBreak);
  }
  if (inFootnoteDef) finishFootnoteDef();
  flush(sourceLines.length);

  let footnotes: MarkdownFootnotes | undefined;
  const firstRefChunks = new Map<typeof table, number>();
  if (
    isBodyLine !== null &&
    !footnoteCapExceeded &&
    chunks.length > 1 &&
    capturedFootnoteKeys.size > 0
  ) {
    let clearedThrough = 0;
    for (const line of quotedFenceLines) {
      if (line >= clearedThrough) clearedThrough = clearQuotedFences(sourceLines, line, isBodyLine);
    }
    let anyRef = false;
    const chunkRefs: string[][] = chunkLineRanges.map(([start, end], index) => {
      // Oversized chunks display as source, so their references have no anchors.
      if (chunks[index]!.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) return [];
      const refs: string[] = [];
      let block: string[] = [];
      let blockQuoteDepth = 0;
      const flushBlock = () => {
        if (block.length === 0) return;
        refs.push(
          ...extractFootnoteRefs(block.join("\n"), capturedFootnoteKeys, sharedIdentifiers, math),
        );
        block = [];
      };
      let tableColumns = 0;
      const continuedTable = tableCuts.get(index - 1);
      if (continuedTable) {
        tableColumns = splitTableCells(sourceLines[continuedTable.startLine]!, math).length;
      }
      for (let i = start; i < end; i++) {
        if (isBodyLine[i] === 4) {
          flushBlock();
          const cells = splitTableCells(sourceLines[i]!, math);
          if ((i === start && !continuedTable) || isBodyLine[i - 1] !== 4)
            tableColumns = cells.length;
          for (const cell of cells.slice(0, tableColumns))
            refs.push(
              ...extractFootnoteRefs(cell, capturedFootnoteKeys, sharedIdentifiers, math, true),
            );
          continue;
        }
        // Headings and breaks stand alone; a list item or quote ends the paragraph before it
        // but its own text can run on, so code spans cannot pair across these boundaries.
        if (isBodyLine[i] === 2 || isBodyLine[i] === 3) flushBlock();
        if (isBodyLine[i]) {
          const line = sourceLines[i]!;
          const markers = QUOTE_MARKERS.exec(line)?.[0] ?? "";
          const content = line.slice(markers.length);
          const afterHeading =
            block.length > 0 && ATX_HEADING.test(containedContent(sourceLines[i - 1]!));
          if (afterHeading && !markers) flushBlock();
          if (block.length === 0)
            blockQuoteDepth = CONTAINED_PREFIX.exec(line)![0].split(">").length;
          // Markers left on a line that may start a new block keep images from closing across it.
          const continues =
            block.length > 0 &&
            !afterHeading &&
            markers.split(">").length <= blockQuoteDepth &&
            !content.includes("|") &&
            !SETEXT_UNDERLINE.test(content) &&
            !interruptsFootnoteDefinition(content, math, true);
          block.push(continues ? content : line);
        }
        if (isBodyLine[i] === 0 || isBodyLine[i] === 2) flushBlock();
      }
      flushBlock();
      if (refs.length > 0) anyRef = true;
      return refs;
    });
    for (const [index, cutTable] of tableCuts) {
      if (tableCuts.get(index - 1) === cutTable) continue;
      let last = index;
      while (tableCuts.get(last) === cutTable) last++;
      if (chunkRefs.slice(index, last + 1).some((refs) => refs.length > 0)) {
        firstRefChunks.set(cutTable, index);
      }
    }
    if (anyRef) {
      footnotes = {
        stubs: capturedFootnoteLabels.map((label) => `[^${label}]: .`).join("\n"),
        definitions: footnoteDefs.join("\n\n"),
        definitionSpans: footnoteDefSpans,
        chunkRefs,
      };
    }
  }

  const longTables = new Map<typeof table, MarkdownLongTable>();
  for (const cutTable of new Set(tableCuts.values())) {
    const { startLine, endLine } = cutTable;
    const rowsStart = lineStarts[startLine + 2]!;
    const firstRefChunk = firstRefChunks.get(cutTable);
    longTables.set(cutTable, {
      source: text.slice(lineStarts[startLine], lineStarts[endLine] ?? text.length),
      head: text.slice(lineStarts[startLine], rowsStart),
      ruler:
        tablePieceChars < LARGE_MARKDOWN_CHUNK_MAX_CHARS
          ? tableRuler(
              sourceLines.slice(startLine + 2, endLine),
              splitTableCells(sourceLines[startLine]!, math).length,
              math,
            )
          : [],
      ...(firstRefChunk !== undefined && { firstRefChunk }),
    });
  }
  for (const [index, cutTable] of tableCuts) {
    const longTable = longTables.get(cutTable)!;
    chunks[index] = {
      ...chunks[index]!,
      table: longTable,
      tablePart: tableCuts.has(index - 1) ? "middle" : "first",
    };
    if (!tableCuts.has(index + 1)) {
      chunks[index + 1] = { ...chunks[index + 1]!, table: longTable, tablePart: "last" };
    }
  }

  return footnotes
    ? { chunks, definitions: definitions.join("\n"), footnotes }
    : { chunks, definitions: definitions.join("\n") };
}

// These take an escape first: an escaped bracket that opened a match would each scan to the end.
const BRACKETED_LABEL = /\\.|\[((?:\\.|[^[\]\\])+)\]/g;
const DEFINITION_LABEL = /^ {0,3}\[((?:\\[^]|[^[\]\\])+)\]:/;
const FOOTNOTE_REF = /(\\.)|\[\^(?:[^ \t\n\r\\[\]]|\\[^\r\n])+\]/g;
// Enough of the widest cells that the estimate below need not rank them exactly.
const RULER_CELLS = 8;
// Well past the 24rem that a column of a file preview stops growing at.
const RULER_WIDTH = 600;
// Text this long is wider than RULER_WIDTH, so a longer cell is measured by a sample of it.
const RULER_CELL_CHARS = 200;
// Links and autolinks measure as their text. No part can run past the next opener, so a cell of
// unmatched brackets stays linear.
const CELL_MARKUP =
  /\\(.)|!?\[((?:\\.|[^[\]\\])*)\]\([^()]*\)|<(?:([a-z][a-z0-9+.-]{1,31}:[^<>\s]*)|[^<>]*)>|[*`~]/gi;

// Rough character widths in tenths of an em; cells of one length still differ by their letters.
const CHAR_WIDTHS = Uint8Array.from({ length: 128 }, (_, code) => {
  const char = String.fromCharCode(code);
  if (" .,:;'|!()[]ijltfr1I".includes(char)) return 3;
  if ("mwMW@%&".includes(char)) return 9;
  return code >= 65 && code <= 90 ? 7 : 6;
});

/** The width of a cell's text on one line, and of its longest word. */
function textWidths(text: string) {
  let line = 0;
  let word = 0;
  let longestWord = 0;
  let wordEnd = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const width = code < 128 ? CHAR_WIDTHS[code]! : code < 0x1100 ? 6 : 10;
    line += width;
    word = code === 32 || code === 45 ? 0 : word + width;
    if (word > longestWord) {
      longestWord = word;
      wordEnd = i + 1;
    }
  }
  return { line, longestWord, wordEnd };
}

/** The start of a cell's text, with nothing in it that Markdown would read as markup. */
const plainSample = (text: string) =>
  text.slice(0, RULER_CELL_CHARS).replace(/[|\\`*_~<>&[\]$]/g, "x");

/** Rows made of each column's longest cells and of its cells with the longest words. */
function tableRuler(rows: readonly string[], columns: number, math: boolean): string[] {
  type Ranked = Array<{ readonly cell: string; readonly width: number }>;
  const rank = (ranked: Ranked, cell: string, width: number) => {
    // One cell of the full width settles the column.
    if ((ranked[0]?.width ?? 0) >= RULER_WIDTH) return;
    if (width >= RULER_WIDTH) ranked.length = 0;
    if (ranked.length === RULER_CELLS && width <= ranked.at(-1)!.width) return;
    if (ranked.some((entry) => entry.cell === cell)) return;
    const at = ranked.findIndex((entry) => entry.width < width);
    ranked.splice(at === -1 ? ranked.length : at, 0, { cell, width });
    if (ranked.length > RULER_CELLS) ranked.pop();
  };
  const longest = Array.from({ length: columns }, (): Ranked => []);
  const longestWord = Array.from({ length: columns }, (): Ranked => []);
  for (const row of rows) {
    const cells = splitTableCells(row, math);
    for (let column = 0; column < columns && column < cells.length; column++) {
      const cell = cells[column]!.trim().replace(FOOTNOTE_REF, "$1");
      const text = cell.replace(CELL_MARKUP, "$1$2$3");
      const { line, longestWord: word, wordEnd } = textWidths(text);
      if (cell.length <= RULER_CELL_CHARS) {
        rank(longest[column]!, cell, line);
        rank(longestWord[column]!, cell, word);
      } else {
        const wordStart =
          Math.max(text.lastIndexOf(" ", wordEnd - 1), text.lastIndexOf("-", wordEnd - 1)) + 1;
        rank(longest[column]!, plainSample(text), line);
        rank(longestWord[column]!, plainSample(text.slice(wordStart, wordEnd)), word);
      }
    }
  }
  return [longest, longestWord].flatMap((ranked) =>
    Array.from(
      { length: RULER_CELLS },
      (_, index) => `| ${ranked.map((cells) => cells[index]?.cell ?? "").join(" | ")} |`,
    ),
  );
}

export function joinMarkdownChunks(chunks: readonly MarkdownChunk[]): string {
  return chunks
    .map((chunk, index) =>
      index + 1 < chunks.length ? `${chunk.text}${chunk.separator ?? "\n"}` : chunk.text,
    )
    .join("");
}

const continuesTable = (chunk: Pick<MarkdownChunk, "tablePart">) =>
  chunk.tablePart === "middle" || chunk.tablePart === "last";

/** The Markdown that renders a piece on its own: a piece of a long table repeats its header. */
export function markdownChunkSource(chunk: MarkdownChunk): string {
  return continuesTable(chunk) ? chunk.table!.head + chunk.text : chunk.text;
}

/** A piece with its table's ruler rows: last in a first part, else after the repeated header. */
function withTableRuler(chunk: Pick<MarkdownChunk, "text" | "table" | "tablePart">) {
  const { text, table, tablePart } = chunk;
  if (!table) return { text, headChars: 0 };
  const ruler = table.ruler.join("\n");
  if (tablePart === "first") return { text: `${text}\n${ruler}`, headChars: 0 };
  // The header is hidden, and its references would count again.
  const head = `${table.head.replace(FOOTNOTE_REF, "$1")}${ruler}\n`;
  return { text: head + text, headChars: head.length };
}

/** Prepends shared definitions in document order; source offsets shift by the prefix length. */
export function withMarkdownDefinitions(text: string, definitions: string): string {
  if (!definitions) return text;
  const masked = maskMarkdownFrontmatter(text);
  return masked.startsWith("\uFEFF")
    ? `\uFEFF${definitions}\n\n${masked.slice(1)}`
    : `${definitions}\n\n${masked}`;
}

export interface PreparedMarkdownChunk {
  readonly text: string;
  readonly offsetShift: number;
  readonly footnotesMode?: "omit" | "omit-seeded" | undefined;
}

/**
 * Prepares one chunk of a split Markdown document with shared link definitions and, when the
 * chunk references document footnotes, stub definitions plus prior references so footnote numbers
 * and backref IDs match the whole document.
 */
export function prepareMarkdownChunk(
  chunk: Pick<MarkdownChunk, "text" | "table" | "tablePart">,
  chunkIndex: number,
  definitions: string,
  footnotes?: MarkdownFootnotes,
): PreparedMarkdownChunk {
  const { text: chunkText, headChars } = withTableRuler(chunk);
  if (!footnotes) {
    return {
      text: withMarkdownDefinitions(chunkText, definitions),
      offsetShift: headChars + (definitions ? definitions.length + 2 : 0),
    };
  }
  const refsInChunk = footnotes.chunkRefs[chunkIndex];
  if (!refsInChunk || refsInChunk.length === 0) {
    return {
      text: withMarkdownDefinitions(chunkText, definitions),
      offsetShift: headChars + (definitions ? definitions.length + 2 : 0),
      footnotesMode: "omit",
    };
  }
  const priorRefs: string[] = [];
  for (let i = 0; i < chunkIndex; i++) {
    const refs = footnotes.chunkRefs[i];
    if (refs) priorRefs.push(...refs);
  }
  const prefixParts: string[] = [];
  if (definitions) prefixParts.push(definitions);
  prefixParts.push(footnotes.stubs);
  if (priorRefs.length > 0) {
    prefixParts.push(priorRefs.map((label) => `[^${label}]`).join(" "));
  } else {
    // An HTML comment closes the last stub footnote so a chunk starting with 4-space indented code
    // cannot be absorbed as a continuation of that stub.
    prefixParts.push("<!-- -->");
  }
  const prefix = prefixParts.join("\n\n");
  return {
    text: withMarkdownDefinitions(chunkText, prefix),
    offsetShift: headChars + prefix.length + 2,
    footnotesMode: priorRefs.length > 0 ? "omit-seeded" : "omit",
  };
}

/** Prepares a whole long table, with the footnote numbers its pieces show. */
export function prepareMarkdownLongTable(
  { source, firstRefChunk }: MarkdownLongTable,
  definitions: string,
  footnotes?: MarkdownFootnotes,
): PreparedMarkdownChunk {
  if (!footnotes) return prepareMarkdownChunk({ text: source }, 0, definitions);
  // The references before the table set its footnote numbers.
  const chunkRefs = [
    footnotes.chunkRefs.slice(0, firstRefChunk ?? 0).flat(),
    firstRefChunk === undefined ? [] : ["table"],
  ];
  return prepareMarkdownChunk({ text: source }, 1, definitions, { ...footnotes, chunkRefs });
}

/** A long table's source, with the link definitions its cells use. */
export function markdownLongTableSource(
  { source }: MarkdownLongTable,
  definitions: readonly string[],
): string {
  const labels = new Set<string>();
  for (const [, label] of source.matchAll(BRACKETED_LABEL)) {
    if (label !== undefined) labels.add(footnoteLabelKey(label));
  }
  const used = definitions.filter((definition) => {
    const label = DEFINITION_LABEL.exec(definition)?.[1];
    return label !== undefined && labels.has(footnoteLabelKey(label));
  });
  return [source.trim(), ...(used.length > 0 ? [used.join("\n")] : [])].join("\n\n");
}

export interface MarkdownFootnotesSection {
  readonly text: string;
  /** Maps an offset in `text` to the file, or null outside the footnote definitions. */
  readonly fileOffset: (offset: number) => number | null;
}

/** Builds the Markdown source for the single trailing footnotes section of a split document. */
export function buildMarkdownFootnotesSection(
  definitions: string,
  footnotes?: MarkdownFootnotes,
): MarkdownFootnotesSection | null {
  if (!footnotes || !footnotes.definitions) return null;
  const allRefs = footnotes.chunkRefs.flat();
  if (allRefs.length === 0) return null;
  const parts: string[] = [];
  if (definitions) parts.push(definitions);
  parts.push(allRefs.map((label) => `[^${label}]`).join(" "));
  parts.push(footnotes.definitions);
  const text = parts.join("\n\n");
  const { definitionSpans } = footnotes;
  return {
    text,
    fileOffset: (offset) => {
      let start = text.length - footnotes.definitions.length;
      for (const [fileStart, length] of definitionSpans) {
        if (offset < start) return null;
        if (offset < start + length) return fileStart + offset - start;
        start += length + 2;
      }
      return null;
    },
  };
}

/** Maps a footnote backref (`fnref-<fnNumber>` / `fnref-<fnNumber>-<occurrence>`) to its chunk. */
export function findFootnoteRefChunkIndex(
  footnotes: MarkdownFootnotes,
  fnNumber: number,
  occurrence: number,
): number | null {
  if (fnNumber < 1 || occurrence < 1) return null;
  const numberByKey = new Map<string, number>();
  const countByNumber = new Map<number, number>();
  let nextNumber = 1;
  for (let chunkIndex = 0; chunkIndex < footnotes.chunkRefs.length; chunkIndex++) {
    const refs = footnotes.chunkRefs[chunkIndex];
    if (!refs) continue;
    for (const label of refs) {
      const key = footnoteLabelKey(label);
      let num = numberByKey.get(key);
      if (num === undefined) {
        num = nextNumber++;
        numberByKey.set(key, num);
      }
      const occ = (countByNumber.get(num) ?? 0) + 1;
      countByNumber.set(num, occ);
      if (num === fnNumber && occ === occurrence) {
        return chunkIndex;
      }
    }
  }
  return null;
}
