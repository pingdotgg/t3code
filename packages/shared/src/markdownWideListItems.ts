import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);
// Five spaces after a list marker leave no extra indentation in the code text, so only 6+ spaces recover.
const WIDE_LIST_ITEM_GLOBAL =
  /(?:^|[\r\n])[\t >]*(?:(?:[-+*]|\d{1,9}[.)])[ \t][\t >]*)*(?:[-+*]|\d{1,9}[.)]) {6}/g;
// Cap reparsing because micromark itself goes superlinear on tens of thousands of tiny list items.
export const MAX_WIDE_LIST_MATCHES = 10_000;
const POSSIBLE_TASK = /\[[ xX]\](?:[ \t\r\n]|$)/;
const ORDERED_MARKER = /\d{1,9}([.)])/y;

type Edit = readonly [start: number, end: number, content?: string];

export function countWideListItems(source: string): number {
  WIDE_LIST_ITEM_GLOBAL.lastIndex = 0;
  let count = 0;
  while (WIDE_LIST_ITEM_GLOBAL.exec(source) !== null) {
    count++;
    if (count > MAX_WIDE_LIST_MATCHES) return count;
  }
  return count;
}

function findLineEnd(source: string, offset: number): number {
  for (let index = offset; index < source.length; index++) {
    if (source[index] === "\n" || source[index] === "\r") return index;
  }
  return source.length;
}

function leadingIndentWidth(text: string, startCol = 0): number {
  let col = startCol;
  for (const ch of text) {
    if (ch === " ") col++;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col - startCol;
}

function stripQuotePrefix(line: string, quoteDepth: number): { rest: string; col: number } {
  let pos = 0;
  let col = 0;
  for (let depth = 0; depth < quoteDepth && pos < line.length; depth++) {
    let scan = pos;
    let scanCol = col;
    while (scan < line.length && (line[scan] === " " || line[scan] === "\t") && scanCol - col < 4) {
      scanCol += line[scan] === "\t" ? 4 - (scanCol % 4) : 1;
      scan++;
    }
    if (scanCol - col >= 4 || line[scan] !== ">") break;
    scan++;
    scanCol++;
    if (line[scan] === " ") {
      scan++;
      scanCol++;
    } else if (line[scan] === "\t") {
      // CommonMark consumes one column of a tab immediately after `>`.
      const tabEnd = scanCol + 4 - (scanCol % 4);
      if (tabEnd - scanCol <= 1) scan++;
      scanCol++;
    }
    pos = scan;
    col = scanCol;
  }
  return { rest: line.slice(pos), col };
}

function startsWithDefinition(text: string): boolean {
  if (text[0] !== "[") return false;
  let index = 1;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\\") index += 2;
    else if (ch === "[") return false;
    else if (ch === "]") return text[index + 1] === ":";
    else index++;
  }
  return false;
}

function isFenceOpener(firstLine: string): boolean {
  return /^`{3,}[^`]*$/.test(firstLine) || /^~{3,}/.test(firstLine);
}

// Keep plain or uninterruptible lines after a recovered item from merging as lazy continuations.
function isSafeLineAfterRecoveredItem(
  source: string,
  nextOffset: number,
  quoteDepth: number,
  codeHasFollowingBlock: boolean,
  orderedDelimiter: string | undefined,
): boolean {
  if (nextOffset >= source.length) return true;
  const { rest, col } = stripQuotePrefix(
    source.slice(nextOffset, findLineEnd(source, nextOffset)),
    quoteDepth,
  );
  const trimmed = rest.trimStart();
  if (trimmed === "") return true;
  if (!codeHasFollowingBlock && leadingIndentWidth(rest, col) >= 4) return false;
  if (trimmed.startsWith(">")) return true;
  if (/^#{1,6}(?:[ \t]|$)/.test(trimmed)) return true;
  if (isFenceOpener(trimmed)) return true;
  if (/^[-+*](?:[ \t]|$)/.test(trimmed)) {
    return !codeHasFollowingBlock || /[ \t]\S/.test(trimmed);
  }
  const ordered = /^\d{1,9}([.)])(?:[ \t]|$)/.exec(trimmed);
  if (ordered) {
    return (
      (!codeHasFollowingBlock || /[ \t]\S/.test(trimmed)) &&
      (ordered[0].startsWith("1.") ||
        ordered[0].startsWith("1)") ||
        (!codeHasFollowingBlock && ordered[1] === orderedDelimiter))
    );
  }
  if (!codeHasFollowingBlock && /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(trimmed)) return true;
  return false;
}

// Keep block starters on the first recovered line literal instead of opening a new block.
function escapeRecoveredLineStart(
  firstLine: string,
  dedented: string,
): readonly [length: number, replacement: string] | null {
  if (/^#(?=#{0,5}(?:[ \t]|$))/.test(firstLine)) return [1, "\\#"];
  if (firstLine.startsWith(">")) return [1, "\\>"];
  const thematic = /^([-*_])(?=(?:[ \t]*\1){2,}[ \t]*$)/.exec(firstLine);
  if (thematic) return [1, `\\${thematic[1]}`];
  const bullet = /^([-+*])(?=[ \t]|$)/.exec(firstLine);
  if (bullet) return [1, `\\${bullet[1]}`];
  const ordered = /^(\d{1,9})([.)])(?=[ \t]|$)/.exec(firstLine);
  if (ordered) return [ordered[1]!.length + 1, `${ordered[1]}\\${ordered[2]}`];
  const backtickFence = /^(`{3,})[^`]*$/.exec(firstLine);
  if (backtickFence) return [backtickFence[1]!.length, backtickFence[1]!.replace(/`/g, "\\`")];
  const tildeFence = /^(~{3,})/.exec(firstLine);
  if (tildeFence) return [tildeFence[1]!.length, tildeFence[1]!.replace(/~/g, "\\~")];
  if (/^\[[ xX]\](?:[ \t]|$)/.test(firstLine) || startsWithDefinition(dedented)) return [1, "\\["];
  return null;
}

function hasTaskCheckbox(node: Root | RootContent, source: string): boolean {
  if (node.type === "listItem") {
    const first = node.children[0];
    if (
      typeof node.checked === "boolean" ||
      (first?.type === "paragraph" &&
        /^\[[ xX]\][ \t]*$/.test(
          source.slice(first.position?.start.offset, first.position?.end.offset),
        ))
    ) {
      return true;
    }
  }
  return "children" in node && node.children.some((child) => hasTaskCheckbox(child, source));
}

function collectWideListItemEdits(
  node: Extract<RootContent, { type: "listItem" }>,
  code: Extract<RootContent, { type: "code" }>,
  source: string,
  quoteDepth: number,
  edits: Edit[],
): void {
  const start = code.position?.start;
  if (
    start?.offset === undefined ||
    start.line !== node.position?.start.line ||
    source[start.offset] !== " "
  ) {
    return;
  }
  const lines = code.value.split(/\r\n?|\n/);
  const indent = /^ */.exec(lines[0]!)![0].length;
  if (indent === 0) return;
  const dedentedLines = lines.map((line) =>
    line.slice(Math.min(indent, /^ */.exec(line)![0].length)),
  );
  const firstLine = dedentedLines[0]!;
  // Skip when a tab immediately follows the stripped spaces so it cannot bypass line-start escaping.
  if (firstLine.startsWith("\t")) return;
  const hasContinuation = lines.some((line, index) => index > 0 && line.trim() !== "");
  // Escaping only a fence opener leaves its closing fence to open a code block, and a line-1 HTML
  // opener with continuation lines can swallow following Markdown as a raw HTML block.
  if (hasContinuation && (isFenceOpener(firstLine) || firstLine.startsWith("<"))) return;
  const escape = escapeRecoveredLineStart(firstLine, dedentedLines.join("\n"));
  if (escape) dedentedLines[0] = `${escape[1]}${firstLine.slice(escape[0])}`;
  const dedented = dedentedLines.join("\n");
  if (hasContinuation || POSSIBLE_TASK.test(dedented)) {
    const itemMarkdown = `- ${dedentedLines
      .map((line, index) => (index === 0 || !line ? line : `  ${line}`))
      .join("\n")}`;
    const parsed = parser.parse(itemMarkdown);
    const listItem =
      parsed.children[0]?.type === "list" ? parsed.children[0].children[0] : undefined;
    const firstBlock = listItem?.children[0];
    // Leave tables, setext headings, and continuation tasks as indented code so they don't
    // become blocks or shift source-offset task toggles.
    if (
      (firstBlock?.type !== "paragraph" && firstBlock?.type !== "html") ||
      hasTaskCheckbox(parsed, itemMarkdown)
    ) {
      return;
    }
  }
  const itemEdits: Edit[] = [];
  let offset = start.offset;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    const end = findLineEnd(source, offset);
    const text = end - line.length;
    const removeEnd = text + Math.min(indent, /^ */.exec(line)![0].length);
    const removal = [text - 4, removeEnd] as const;
    // Only runs of spaces are removed; anything else leaves the item as CommonMark reads it.
    if (line.trim() && !/^ +$/.test(source.slice(...removal))) return;
    if (line.trim()) {
      itemEdits.push(removal);
      if (lineIndex === 0 && escape) {
        itemEdits.push([removeEnd, removeEnd + escape[0], escape[1]]);
      }
    }
    offset = source[end] === "\r" && source[end + 1] === "\n" ? end + 2 : end + 1;
  }
  ORDERED_MARKER.lastIndex = node.position!.start.offset!;
  const orderedDelimiter = ORDERED_MARKER.exec(source)?.[1];
  if (
    !isSafeLineAfterRecoveredItem(
      source,
      offset,
      quoteDepth,
      node.children.length > 1,
      orderedDelimiter,
    )
  ) {
    return;
  }
  edits.push(...itemEdits);
}

/**
 * CommonMark reads text five or more spaces past a list marker as indented code. Web and Find in
 * Thread reparse it as the item's text (`remarkNormalizeListItemIndentation`); the native mobile
 * renderers have no such pass, so this removes the first line's excess indentation from each of
 * the code's lines before they parse it.
 */
export function markdownWithWideListItems(markdown: string): string {
  // remark-parse omits one initial BOM from its source offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const wideCount = countWideListItems(source);
  if (wideCount === 0 || wideCount > MAX_WIDE_LIST_MATCHES) return markdown;
  const edits: Edit[] = [];
  const visit = (node: Root | RootContent, quoteDepth: number) => {
    if (!("children" in node)) return;
    const nextQuoteDepth = quoteDepth + (node.type === "blockquote" ? 1 : 0);
    const code = node.type === "listItem" ? node.children[0] : undefined;
    if (code?.type === "code") {
      collectWideListItemEdits(
        node as Extract<RootContent, { type: "listItem" }>,
        code,
        source,
        quoteDepth,
        edits,
      );
      for (let index = 1; index < node.children.length; index++) {
        visit(node.children[index]!, nextQuoteDepth);
      }
      return;
    }
    for (const child of node.children) visit(child, nextQuoteDepth);
  };
  visit(parser.parse(source), 0);
  if (edits.length === 0) return markdown;
  const parts: string[] = [bom];
  let offset = 0;
  for (const [start, end, content = ""] of edits) {
    parts.push(source.slice(offset, start), content);
    offset = end;
  }
  parts.push(source.slice(offset));
  return parts.join("");
}
