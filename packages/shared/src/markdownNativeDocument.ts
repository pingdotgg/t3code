export { decodeString as decodeMarkdownDestination } from "micromark-util-decode-string";
import type { Root, RootContent } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";
import {
  isBareLink,
  remarkEndAutolinksAtScriptPunctuation,
} from "./markdownScriptPunctuationAutolinks.ts";
import {
  absoluteFilePathMatches,
  isInlineCodeFileLink,
  parseMarkdownFileLink,
} from "./markdownLinks.ts";
import { isWindowsAbsolutePath } from "./path.ts";
import { mathKind, mayContainMath, parseMarkdownWithMath } from "./markdownMath.ts";
import { hasRightToLeftLetter, textDirection } from "./textDirection.ts";

export type MarkdownNode = Root | RootContent;
const imageTitleRanges = new WeakMap<MarkdownNode, readonly [number, number]>();
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkKeepWindowsProsePaths)
  .use(function (this: Processor) {
    (this.data().fromMarkdownExtensions ??= []).push({
      exit: {
        resourceTitleString(token) {
          const title = this.resume();
          const node = this.stack.at(-1);
          if (node?.type === "image" || node?.type === "link") node.title = title;
          if (node?.type === "image")
            imageTitleRanges.set(node, [token.start.offset, token.end.offset]);
        },
      },
    });
  });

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

const HTML_TAG_OPEN = /<!--|<\/?[a-z][a-z0-9-]*/gi;

function htmlTags(content: string): RegExpExecArray[] {
  const tags: RegExpExecArray[] = [];
  let htmlRanges: Array<readonly [number, number]> | undefined;
  let htmlIndex = 0;
  const htmlRangeAt = (index: number) => {
    if (htmlRanges === undefined) {
      htmlRanges = [];
      const [bom, source] = splitLeadingBom(content);
      const visit = (node: MarkdownNode) => {
        if (node.type === "html" && node.position)
          htmlRanges!.push([
            bom.length + node.position.start.offset!,
            bom.length + node.position.end.offset!,
          ]);
        else if ("children" in node) node.children.forEach(visit);
      };
      visit(parse(source));
    }
    while (htmlRanges[htmlIndex] && htmlRanges[htmlIndex]![1] <= index) htmlIndex++;
    const range = htmlRanges[htmlIndex];
    return range !== undefined && index >= range[0] ? range : undefined;
  };
  HTML_TAG_OPEN.lastIndex = 0;
  let tag: RegExpExecArray | null;
  while ((tag = HTML_TAG_OPEN.exec(content)) !== null) {
    let end = -1;
    let restart = -1;
    if (isEscaped(content, tag.index) && htmlRangeAt(tag.index) === undefined) continue;
    if (tag[0] === "<!--") {
      const range = htmlRangeAt(tag.index);
      if (range === undefined) continue;
      const close = content.slice(HTML_TAG_OPEN.lastIndex, range[1]).indexOf("-->");
      end = close < 0 ? range[1] : HTML_TAG_OPEN.lastIndex + close + 3;
    } else {
      let quote: string | null = null;
      let afterEquals = false;
      let bareValue = false;
      for (let index = HTML_TAG_OPEN.lastIndex; index < content.length; index += 1) {
        const char = content[index]!;
        if ((char === "\r" || char === "\n") && (htmlRangeAt(tag.index)?.[1] ?? 0) <= index) {
          restart = index + 1;
          break;
        }
        if (quote !== null) {
          if (char === quote) quote = null;
        } else if (char === ">") {
          end = index + 1;
          break;
        } else if (char === "<") {
          restart = index;
          break;
        } else if (bareValue) {
          if (/\s/.test(char)) bareValue = false;
        } else if (afterEquals) {
          if (/\s/.test(char)) continue;
          afterEquals = false;
          if (char === '"' || char === "'") quote = char;
          else bareValue = true;
        } else if (char === "=") afterEquals = true;
      }
    }
    if (restart >= 0) {
      HTML_TAG_OPEN.lastIndex = restart;
      continue;
    }
    if (end < 0) break;
    tag[0] = content.slice(tag.index, end);
    tags.push(tag);
    HTML_TAG_OPEN.lastIndex = end;
  }
  return tags;
}

function attribute(tag: string, name: string): string | null {
  const attributes = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/y;
  let cursor = /^<\/?[\w:-]+/.exec(tag)?.[0].length ?? 0;
  while (cursor < tag.length) {
    while (cursor < tag.length && /\s/.test(tag[cursor]!)) cursor += 1;
    if (cursor >= tag.length || tag[cursor] === ">") break;
    attributes.lastIndex = cursor;
    const match = attributes.exec(tag);
    if (!match) {
      while (cursor < tag.length && !/[\s>]/.test(tag[cursor]!)) cursor += 1;
      continue;
    }
    cursor = attributes.lastIndex;
    if (match[1]?.toLowerCase() === name)
      return decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? "");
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
type AnchorState = { readonly pending: string[]; next: number; open: number };

// Code spans keep their text; an odd trailing backslash would escape the closing "]".
function escapeLinkLabel(text: string): string {
  return text.replace(/(`+)[\s\S]*?\1|\\+[[\]]?|[[\]]/g, (part, _ticks, offset: number) => {
    if (part.startsWith("`")) return part;
    const last = part.at(-1);
    if (last === "[" || last === "]") {
      return part.length % 2 === 0 ? part : part.slice(0, -1) + "\\" + last;
    }
    return offset + part.length === text.length && part.length % 2 !== 0 ? part + "\\" : part;
  });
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
  return { pending: replacements, next: 0, open: 0 };
}

const REST_OF_LINE_BLANK = /[^\S\r\n]*(?:\r|\n|$)/y;
const BACKTICK_FENCE_INFO = /[^`\r\n]*(?:\r|\n|$)/y;

function indentWidth(text: string, column = 0): number {
  let width = column;
  for (const char of text) width += char === "\t" ? 4 - (width % 4) : 1;
  return width - column;
}

function fenceContainerWidth(prefix: string): number {
  let width = 0;
  let column = 0;
  let offset = 0;
  const columnAt = (end: number) => {
    while (offset < end) {
      column += prefix[offset++] === "\t" ? 4 - (column % 4) : 1;
    }
    return column;
  };
  for (const marker of prefix.matchAll(/(>|[-+*]|\d{1,9}[.)])([ \t]*)/g)) {
    if (columnAt(marker.index) - width > 3) return -1;
    const start = columnAt(marker.index + marker[1]!.length);
    const padding = columnAt(marker.index + marker[0].length) - start;
    width = start + (marker[1] === ">" ? (padding > 0 ? 1 : 0) : padding > 4 ? 1 : padding);
  }
  return width;
}

function expandTabs(text: string): string {
  if (!text.includes("\t")) return text;
  let column = 0;
  const expanded: string[] = [];
  for (const char of text) {
    const width = char === "\t" ? 4 - (column % 4) : 1;
    expanded.push(char === "\t" ? " ".repeat(width) : char);
    column += width;
  }
  return expanded.join("");
}

function quoteLayout(prefix: string) {
  const content = expandTabs(prefix);
  const indents: number[] = [];
  let offset = 0;
  let column = 0;
  let width = 0;
  let markerEnd = 0;
  let padding = 0;
  let paddingOpen = false;
  let valid = true;
  const appendGap = (gap: string) => {
    column += gap.length;
    if (!paddingOpen) return;
    let spaces = 0;
    while (gap[spaces] === " ") spaces += 1;
    padding += spaces;
    width = markerEnd + (padding > 4 ? 1 : padding);
    if (spaces < gap.length) paddingOpen = false;
  };
  for (const marker of content.matchAll(/>|[-+*]|\d{1,9}[.)]/g)) {
    appendGap(content.slice(offset, marker.index));
    if (marker[0] === ">") {
      if (!valid) return null;
      indents.push(width);
      column = width;
      // Removing a quote joins the retained list padding to the next prefix's spaces.
      padding = width - markerEnd;
      paddingOpen = markerEnd > 0;
      offset = marker.index + (content[marker.index + 1] === " " ? 2 : 1);
    } else {
      if (column - width > 3) valid = false;
      column += marker[0].length;
      markerEnd = column;
      padding = 0;
      paddingOpen = true;
      width = column;
      offset = marker.index + marker[0].length;
    }
  }
  appendGap(content.slice(offset));
  return { indents, width: valid ? width : -1 };
}

function quoteContent(text: string, indents: readonly number[]): string | null {
  if (indents.length === 0) return text;
  text = expandTabs(text);
  let offset = 0;
  let column = 0;
  for (const indent of indents) {
    const marker = text.indexOf(">", offset);
    if (marker < 0) return null;
    const gap = text.slice(offset, marker);
    const position = column + gap.length;
    if (position < indent || position > indent + 3 || /[^ ]/.test(gap)) return null;
    offset = marker + (text[marker + 1] === " " ? 2 : 1);
    column = indent;
  }
  return " ".repeat(column) + text.slice(offset);
}

function isClosingFencePrefix(
  prefix: string | null,
  opening: ReturnType<typeof quoteLayout>,
): boolean {
  if (prefix === null || opening === null || !/^[ \t>]*$/.test(prefix)) return false;
  if (prefix.split(">").length - 1 !== opening.indents.length) return false;
  const closing = quoteContent(prefix, opening.indents);
  return closing !== null && indentWidth(closing) <= opening.width + 3;
}

function isEscaped(content: string, index: number): boolean {
  let backslashes = 0;
  while (content[index - 1 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 1;
}

function isFenceOpening(content: string, opening: RegExpExecArray, prefix: string | null): boolean {
  if (
    opening[0].length < 3 ||
    prefix === null ||
    !/^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t][ \t>]*)*$/.test(prefix)
  )
    return false;
  const containerWidth = fenceContainerWidth(prefix);
  if (containerWidth < 0 || indentWidth(prefix) - containerWidth > 3) return false;
  if (opening[0][0] === "~") return true;
  BACKTICK_FENCE_INFO.lastIndex = opening.index + opening[0].length;
  return BACKTICK_FENCE_INFO.test(content);
}

function containerFenceEnd(
  content: string,
  opening: RegExpExecArray,
  openingLayout: ReturnType<typeof quoteLayout>,
): number {
  if (openingLayout === null) return content.length;
  const indent = openingLayout.width;
  if (indent === 0 && openingLayout.indents.length === 0) return content.length;
  const lines = /(?:\r\n|[\r\n])([^\r\n]*)/g;
  lines.lastIndex = opening.index + opening[0].length;
  let next: RegExpExecArray | null;
  while ((next = lines.exec(content)) !== null) {
    const line = next[1]!;
    if (!line.trim()) continue;
    const body = quoteContent(line, openingLayout.indents);
    if (body !== null && !body.trim()) continue;
    if (body === null || indentWidth(/^[ \t]*/.exec(body)![0]) < indent)
      return next.index + next[0].length - line.length;
    const close = /^([ \t>]*)(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (
      close &&
      isClosingFencePrefix(close[1]!, openingLayout) &&
      close[2]![0] === opening[0][0] &&
      close[2]!.length >= opening[0].length
    )
      return next.index + next[0].length;
  }
  return content.length;
}

function htmlCodeRanges(content: string, tags: RegExpExecArray[]) {
  // An HTML block such as <details> can also contain Markdown fences and code spans.
  const codeRanges: Array<{ start: number; end: number; fenced: boolean }> = [];
  const delimiters = [...content.matchAll(/`+|~{3,}/g)];
  if (delimiters.length === 0) return codeRanges;
  const prefixes = new Map<number, string | null>();
  let scanned = 0;
  let lineStart = 0;
  let prefixOnly = true;
  for (const delimiter of delimiters) {
    while (scanned < delimiter.index) {
      const char = content[scanned]!;
      if (char === "\r" || char === "\n") {
        lineStart = scanned + 1;
        prefixOnly = true;
      } else if (!" \t>+-*0123456789.)".includes(char)) prefixOnly = false;
      scanned += 1;
    }
    prefixes.set(delimiter.index, prefixOnly ? content.slice(lineStart, delimiter.index) : null);
  }
  const backticksByLength = new Map<number, number[]>();
  const fenceOpeners = new Set<number>();
  const fences: number[] = [];
  for (const [index, delimiter] of delimiters.entries()) {
    if (delimiter[0][0] === "`") {
      const matches = backticksByLength.get(delimiter[0].length) ?? [];
      matches.push(index);
      backticksByLength.set(delimiter[0].length, matches);
    }
    if (isFenceOpening(content, delimiter, prefixes.get(delimiter.index) ?? null)) {
      fenceOpeners.add(index);
      fences.push(index);
    }
  }
  // Inline code can span paragraph lines, but never a blank line or a new block.
  const inlineBoundaries: number[] = [];
  let lineOffset = 0;
  for (const line of content.split(/\r\n|[\r\n]/)) {
    const body = line.replace(/^(?: {0,3}>[ \t]?)+/, "");
    if (
      /^[ \t]*$/.test(body) ||
      /^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-+*]|1[.)])[ \t]+(?=\S)|(?:[-*_][ \t]*){3,}$|[-=]+[ \t]*$)/.test(
        body,
      )
    ) {
      inlineBoundaries.push(lineOffset, lineOffset + line.length);
    }
    lineOffset +=
      line.length +
      (content[lineOffset + line.length] === "\r" && content[lineOffset + line.length + 1] === "\n"
        ? 2
        : 1);
  }
  let boundaryIndex = 0;
  const inlineCursors = new Map<number, number>();
  let fenceCursor = 0;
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
    const openingPrefix = prefixes.get(opening.index) ?? null;
    const fenced = fenceOpeners.has(index);
    if (opening[0][0] === "~" && !fenced) continue;
    const escaped = !fenced && isEscaped(content, opening.index);
    const opener = escaped ? opening[0].slice(1) : opening[0];
    if (!opener) continue;
    const openerStart = opening.index + (escaped ? 1 : 0);
    const openingLayout = fenced ? quoteLayout(openingPrefix!) : null;
    const fenceEnd = fenced ? containerFenceEnd(content, opening, openingLayout) : content.length;
    let closingIndex = -1;
    if (!fenced) {
      while (
        inlineBoundaries[boundaryIndex] !== undefined &&
        inlineBoundaries[boundaryIndex]! <= openerStart
      )
        boundaryIndex++;
      const paragraphEnd = inlineBoundaries[boundaryIndex] ?? content.length;
      const matches = backticksByLength.get(opener.length) ?? [];
      let cursor = inlineCursors.get(opener.length) ?? 0;
      while (matches[cursor] !== undefined && matches[cursor]! <= index) {
        cursor += 1;
      }
      inlineCursors.set(opener.length, cursor);
      while (fences[fenceCursor] !== undefined && fences[fenceCursor]! <= index) fenceCursor += 1;
      const match = matches[cursor];
      if (
        match !== undefined &&
        delimiters[match]!.index < paragraphEnd &&
        (fences[fenceCursor] === undefined || match < fences[fenceCursor]!)
      )
        closingIndex = match;
    } else {
      for (let candidate = index + 1; candidate < delimiters.length; candidate += 1) {
        const closing = delimiters[candidate]!;
        if (closing.index >= fenceEnd) break;
        if (closing[0][0] !== opener[0] || closing[0].length < opener.length) continue;
        REST_OF_LINE_BLANK.lastIndex = closing.index + closing[0].length;
        if (
          isClosingFencePrefix(prefixes.get(closing.index) ?? null, openingLayout) &&
          REST_OF_LINE_BLANK.test(content)
        ) {
          closingIndex = candidate;
          break;
        }
      }
    }
    if (closingIndex === -1) {
      if (!fenced) continue;
      codeRanges.push({ start: opening.index, end: fenceEnd, fenced });
      lastCodeEnd = fenceEnd;
      while (delimiters[index + 1] && delimiters[index + 1]!.index < fenceEnd) index += 1;
      continue;
    }
    const closing = delimiters[closingIndex]!;
    lastCodeEnd = closing.index + closing[0].length;
    codeRanges.push({ start: openerStart, end: lastCodeEnd, fenced });
    index = closingIndex;
  }
  return codeRanges;
}

export function markdownHtmlFenceRanges(
  markdown: string,
): ReadonlyArray<readonly [number, number]> {
  const [bom, source] = splitLeadingBom(markdown);
  const ranges: Array<readonly [number, number]> = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "html" && node.position) {
      const offset = node.position.start.offset!;
      const content = source.slice(offset, node.position.end.offset);
      for (const range of htmlCodeRanges(content, htmlTags(content)))
        if (range.fenced)
          ranges.push([bom.length + offset + range.start, bom.length + offset + range.end]);
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(parse(source));
  return ranges;
}

export function markdownHtmlTags(content: string): RegExpExecArray[] {
  const tags = htmlTags(content);
  const codeRanges = htmlCodeRanges(content, tags);
  let rangeIndex = 0;
  return tags.filter((tag) => {
    while (codeRanges[rangeIndex] && codeRanges[rangeIndex]!.end <= tag.index) rangeIndex++;
    const range = codeRanges[rangeIndex];
    return range === undefined || tag.index < range.start;
  });
}

/**
 * Called only for parsed HTML nodes, so Markdown code examples keep their literal tags.
 * `anchors` is shared across sibling inline HTML nodes because each of those carries a single tag.
 */
export function markdownHtmlContent(
  content: string,
  options: { readonly anchors?: AnchorState | undefined; readonly inTableCell?: boolean } = {},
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
  if (tag.startsWith("<!--")) return tag.endsWith("-->") ? "" : tag;
  if (ANCHOR_TAG.test(tag)) {
    const replacement = anchors.pending[anchors.next++] ?? "";
    if (replacement === "[") anchors.open += 1;
    else if (replacement) anchors.open -= 1;
    return replacement;
  }
  if (/^<img\b/i.test(tag)) {
    const src = attribute(tag, "src");
    if (!src) return "";
    const alt = (attribute(tag, "alt") ?? "")
      .replace(/\r\n|[\r\n]/g, " ")
      .replace(/[\\[\]&|]/g, "\\$&");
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

function lineEndingBefore(source: string, position: number): string {
  return source[position - 1] === "\r"
    ? "\r"
    : source.slice(position - 2, position) === "\r\n"
      ? "\r\n"
      : "\n";
}

export function markdownWithHtml(markdown: string): string {
  if (!/<(?:!--|\/?[a-z])/i.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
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
    for (const [index, child] of children.entries()) {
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
      const previous = children[index - 1];
      if (
        previous?.type === "table" &&
        previous.position?.end.line !== undefined &&
        child.position?.start.line === previous.position.end.line + 1 &&
        (node.type === "root" || node.type === "blockquote" || node.type === "listItem") &&
        (end !== source.length || child.value.includes(">"))
      ) {
        let lineStart = start;
        while (lineStart > 0 && !/[\r\n]/.test(source[lineStart - 1]!)) lineStart -= 1;
        const prefix = source.slice(lineStart, start);
        const ending = lineEndingBefore(source, lineStart);
        edits.push({ start: lineStart, end: lineStart, content: `${prefix.trimEnd()}${ending}` });
      }
      edits.push({ start, end, content });
    }
  };
  visit(parse(markdown), false, false);
  return applyMarkdownEdits(markdown, edits);
}

/** Parsed reference identities and destinations, with the first definition winning. */
export function markdownReferenceDefinitionUrls(
  markdown: string,
  flattenHtml = true,
): ReadonlyMap<string, string> {
  const definitions = new Map<string, string>();
  const visit = (node: MarkdownNode) => {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parse(flattenHtml ? normalizedMarkdown(markdown) : markdown));
  return definitions;
}

/** Reference definitions as authored, one line each, so a Windows destination keeps its backslashes. */
export function markdownReferenceDefinitions(markdown: string, flattenHtml = true): string[] {
  if (!markdown.includes("]:")) return [];
  const flattened = flattenHtml ? markdownWithHtml(markdown) : markdown;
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

/** Definitions each independent fragment uses, keeping the reply's first definition of a label. */
export function markdownReferenceDefinitionsForFragments(
  markdown: string,
  fragments: ReadonlyArray<string>,
): ReadonlyArray<ReadonlyArray<string>> {
  if (fragments.length === 0) return [];
  const definitions = markdownReferenceDefinitions(markdown, false);
  if (definitions.length === 0) return fragments.map(() => []);
  const prefix = `${definitions.join("\n")}\n\n`;
  const firstDefinitions = new Map<string, { definition: string; order: number }>();
  for (const node of parse(prefix).children) {
    if (node.type === "definition" && !firstDefinitions.has(node.identifier))
      firstDefinitions.set(node.identifier, {
        definition: prefix.slice(node.position?.start.offset, node.position?.end.offset),
        order: firstDefinitions.size,
      });
  }
  return fragments.map((fragment) => {
    const flattened = splitLeadingBom(markdownWithHtml(fragment))[1];
    const labels = new Set<string>();
    let labelStart = -1;
    for (let index = 0; index < flattened.length; index += 1) {
      const character = flattened[index];
      if (character === "\\") index += 1;
      else if (character === "[") labelStart = index + 1;
      else if (character === "]" && labelStart >= 0) {
        labels.add(flattened.slice(labelStart, index));
        labelStart = -1;
      }
    }
    const identifiers = new Set<string>();
    for (const label of labels) {
      // Raw scans include quote prefixes that mdast removes from continued labels.
      for (const candidate of [label, label.replace(/(\r\n|[\r\n])[ \t]*(?:>[ \t]*)+/g, "$1")]) {
        const identifier = candidate
          .replaceAll("\0", "\uFFFD")
          .replace(/[\t\n\r ]+/g, " ")
          .replace(/^ | $/g, "")
          .toLowerCase()
          .toUpperCase()
          .toLowerCase();
        if (firstDefinitions.has(identifier)) identifiers.add(identifier);
      }
    }
    const candidates = [...identifiers]
      .flatMap((identifier) => {
        const definition = firstDefinitions.get(identifier);
        return definition === undefined ? [] : [{ identifier, ...definition }];
      })
      .sort((a, b) => a.order - b.order);
    if (candidates.length === 0) return [];
    const fragmentPrefix = `${candidates.map(({ definition }) => definition).join("\n")}\n\n`;
    const used = new Set<string>();
    const visit = (node: MarkdownNode) => {
      if (
        (node.type === "imageReference" || node.type === "linkReference") &&
        node.position?.start.offset !== undefined &&
        node.position.start.offset >= fragmentPrefix.length
      )
        used.add(node.identifier);
      if ("children" in node) node.children.forEach(visit);
    };
    visit(parse(fragmentPrefix + flattened));
    return candidates
      .filter(({ identifier }) => used.has(identifier))
      .map(({ definition }) => definition);
  });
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

export function markdownWithInlineFileLinks(markdown: string, fileLink: RegExp): string {
  return transformNativeMarkdown(markdown, fileLink, false);
}

function transformNativeMarkdown(
  markdown: string,
  fileLink: RegExp | undefined,
  tableBreaks: boolean,
): string {
  const breakTables = tableBreaks && mayNeedTableNormalization(markdown);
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
  if (!linkFiles && !linkProseFiles && !breakTables) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  const fileEdits: MarkdownEdit[] = [];
  const tableEdits: MarkdownEdit[] = [];
  let rewritesPipe = false;
  const visit = (node: MarkdownNode, nextBlock?: MarkdownNode) => {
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
        if (breakTables && child.type === "table" && start?.offset !== undefined) {
          let lineStart = start.offset;
          while (lineStart > 0 && !/[\r\n]/.test(source[lineStart - 1]!)) lineStart -= 1;
          const [, prefix = "", header = "", ending = "\n", markers = "", delimiter = ""] =
            /^([ \t>]*)([^\r\n]*)(\r\n|\r|\n)([ \t>]*)([^\r\n]*)/.exec(source.slice(lineStart)) ??
            [];
          const firstCell = source.slice(start.offset, lineStart + prefix.length + header.length);
          const headerNeedsPipe =
            tablePipeOffset(firstCell) >= 0 &&
            (/^(?:\d+[.)](?:[ \t]|$)|[-+*][ \t]*$)/.test(firstCell) || /^`{3,}/.test(firstCell));
          if (previous?.type === "paragraph" && previous.position?.end.line === start.line - 1) {
            // Replace only the container prefix, leaving cell edits disjoint from the table break.
            edits.push({
              start: lineStart,
              end: lineStart + prefix.length,
              content: `${markers.trimEnd()}${lineEndingBefore(source, lineStart)}${markers}${headerNeedsPipe && start.offset === lineStart + prefix.length ? "| " : ""}`,
            });
          }
          if (
            headerNeedsPipe &&
            (previous?.type !== "paragraph" ||
              previous.position?.end.line !== start.line - 1 ||
              start.offset > lineStart + prefix.length)
          ) {
            edits.push({
              start: start.offset,
              end: start.offset,
              content: "| ",
            });
          }
          const next = node.children[index + 1] ?? nextBlock;
          if (
            next?.position?.start.offset !== undefined &&
            // Keep an unfinished terminal HTML tag on the existing streaming HTML path.
            (next.type !== "html" ||
              next.position.end.offset !== source.length ||
              next.value.includes(">")) &&
            child.position?.end.line === next.position.start.line - 1
          ) {
            let boundaryStart = next.position.start.offset;
            while (boundaryStart > 0 && !/[\r\n]/.test(source[boundaryStart - 1]!))
              boundaryStart -= 1;
            tableEdits.push({
              start: boundaryStart,
              end: boundaryStart,
              content: `${markers.trimEnd()}${lineEndingBefore(source, boundaryStart)}`,
            });
          }
          for (const row of child.children) {
            const rowStart = row.position?.start.offset;
            const rowEnd = row.position?.end.offset;
            if (rowStart === undefined || rowEnd === undefined) continue;
            const raw = source.slice(rowStart, rowEnd);
            const trimmed = raw.trimEnd();
            const separator = tablePipeOffset(raw);
            if (separator < 0 || (row !== child.children[0] && !raw.startsWith("|"))) {
              tableEdits.push({ start: rowStart, end: rowStart, content: "| " });
              // A terminal body row can still be streaming; its leading pipe is enough when settled.
              const ended =
                row === child.children[0] || /^[^\S\r\n]*[\r\n]/.test(source.slice(rowEnd));
              if (ended && (!trimmed.endsWith("|") || isEscaped(trimmed, trimmed.length - 1)))
                tableEdits.push({ start: rowEnd, end: rowEnd, content: " |" });
            }
            for (const cell of row.children) {
              if (cell.children.length > 0 || !cell.position) continue;
              const start = cell.position.start.offset!;
              const end = cell.position.end.offset!;
              for (let pipe = start; pipe < end; pipe += 1) {
                if (source[pipe] === "|" && source[pipe + 1] === "|")
                  tableEdits.push({ start: pipe + 1, end: pipe + 1, content: " " });
              }
            }
          }
          if (TABLE_DELIMITER_WITHOUT_TRAILING_PIPE.test(delimiter)) {
            const delimiterStart =
              lineStart + prefix.length + header.length + ending.length + markers.length;
            tableEdits.push({
              start: delimiterStart,
              end: delimiterStart + delimiter.length,
              content: `| ${delimiter.trim().replace(/^\|[ \t]*/, "")} |`,
            });
          }
        }
        visit(child, node.children[index + 1] ?? nextBlock);
      });
  };
  visit(parse(markdown));
  // Rewritten pipes can change table structure, so preserve the original pass ordering.
  if (breakTables && rewritesPipe)
    return markdownWithTableBreaks(applyMarkdownEdits(markdown, fileEdits));
  if (tableEdits.length > 0) {
    edits.push(...tableEdits);
    edits.sort((a, b) => a.start - b.start || a.end - b.end);
  }
  return applyMarkdownEdits(markdown, edits);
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

const TABLE_DELIMITER_WITHOUT_TRAILING_PIPE = /^[ \t>]*(?:\|[ \t]*)?:?-+:?[ \t]*\r?$/m;

function mayNeedTableNormalization(markdown: string): boolean {
  if (!markdown.includes("|"))
    return markdown.includes(":") && TABLE_DELIMITER_WITHOUT_TRAILING_PIPE.test(markdown);
  const lines = markdown.split(/\r\n|\r|\n/);
  for (let index = 1; index < lines.length; index += 1) {
    if (TABLE_DELIMITER_WITHOUT_TRAILING_PIPE.test(lines[index]!)) return true;
    if (isTableDelimiterRow(lines[index]!)) return true;
  }
  return false;
}

/** Inline spans at original source offsets, including Markdown inside raw HTML. */
export function markdownInlineCodeRanges(
  markdown: string,
): ReadonlyArray<readonly [number, number]> {
  const [bom, source] = splitLeadingBom(markdown);
  const ranges: Array<readonly [number, number]> = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "inlineCode" && node.position) {
      ranges.push([
        bom.length + node.position.start.offset!,
        bom.length + node.position.end.offset!,
      ]);
    } else if (node.type === "html" && node.position) {
      const offset = node.position.start.offset!;
      const content = source.slice(offset, node.position.end.offset);
      for (const range of htmlCodeRanges(content, htmlTags(content)))
        if (!range.fenced)
          ranges.push([bom.length + offset + range.start, bom.length + offset + range.end]);
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(parse(source));
  return ranges.sort(([a], [b]) => a - b);
}

/** Source offsets image scans must leave literal: code, link syntax and non-image HTML tokens. */
export function markdownCodeRanges(markdown: string): ReadonlyArray<readonly [number, number]> {
  const [bom, source] = splitLeadingBom(markdown);
  const ranges: Array<readonly [number, number]> = [];
  const literalTags = source.includes("<") ? markdownHtmlTags(source) : [];
  const tags = literalTags.filter((tag) => /^<(?:!--|\/?[a-z][a-z0-9-]*(?=[\s/>]))/i.test(tag[0]));
  // HTML is transparent to the native image scan; retain offsets without adding code indentation.
  const codeSource = applyMarkdownEdits(
    source,
    tags.map((tag) => ({
      start: tag.index,
      end: tag.index + tag[0].length,
      content: tag[0].replace(/[^\r\n]/g, "\u200B"),
    })),
  );
  for (const tag of literalTags)
    if (!/^<img[\s/>]/i.test(tag[0]))
      ranges.push([bom.length + tag.index, bom.length + tag.index + tag[0].length]);
  const visit = (node: MarkdownNode) => {
    if ((node.type === "inlineCode" || node.type === "code") && node.position) {
      ranges.push([
        bom.length + node.position.start.offset!,
        bom.length + node.position.end.offset!,
      ]);
    } else if ((node.type === "link" || node.type === "linkReference") && node.position) {
      ranges.push([
        bom.length + (node.children.at(-1)?.position?.end.offset ?? node.position.start.offset!),
        bom.length + node.position.end.offset!,
      ]);
      node.children.forEach(visit);
    } else if (node.type === "image") {
      const title = imageTitleRanges.get(node);
      if (title) ranges.push([bom.length + title[0], bom.length + title[1]]);
    } else if (node.type === "definition" && node.position) {
      ranges.push([
        bom.length + node.position.start.offset!,
        bom.length + node.position.end.offset!,
      ]);
    } else if (node.type === "html" && node.position) {
      const offset = node.position.start.offset!;
      const content = source.slice(offset, node.position.end.offset);
      const tags = htmlTags(content);
      // Raw HTML hides Markdown examples from the outer AST; use the HTML pass's code exclusions.
      for (const range of htmlCodeRanges(content, tags))
        ranges.push([bom.length + offset + range.start, bom.length + offset + range.end]);
      for (const tag of tags)
        if (!/^<img[\s/>]/i.test(tag[0]))
          ranges.push([
            bom.length + offset + tag.index,
            bom.length + offset + tag.index + tag[0].length,
          ]);
    } else if ("children" in node) node.children.forEach(visit);
  };
  if (codeSource !== source) {
    const visitOriginal = (node: MarkdownNode) => {
      if (node.type === "html" || node.type === "definition") visit(node);
      else if (node.type === "code" && node.position) {
        const offset = node.position.start.offset!;
        let lineStart = offset;
        while (lineStart > 0 && source[lineStart - 1] !== "\n" && source[lineStart - 1] !== "\r")
          lineStart -= 1;
        const column = indentWidth(source.slice(lineStart, offset));
        const indent = /^[ \t]*/.exec(source.slice(offset))![0];
        // Fences follow the transparent parse, so raw HTML cannot swallow a closing fence.
        if (indentWidth(indent, column) >= 4) visit(node);
      } else if ("children" in node) node.children.forEach(visitOriginal);
    };
    visitOriginal(parse(source));
  }
  visit(parse(codeSource));
  return ranges.sort(([a], [b]) => a - b);
}

/** Image labels inside an authored link must not become nested playback links. */
export function markdownLinkLabelRanges(
  markdown: string,
): ReadonlyArray<readonly [number, number]> {
  const [bom, source] = splitLeadingBom(markdown);
  const ranges: Array<readonly [number, number]> = [];
  const visit = (node: MarkdownNode) => {
    if ((node.type === "link" || node.type === "linkReference") && node.position) {
      const end = node.children.at(-1)?.position?.end.offset;
      if (end !== undefined)
        ranges.push([bom.length + node.position.start.offset!, bom.length + end]);
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(parse(source));
  return ranges;
}

function tablePipeOffset(line: string): number {
  let separator = line.indexOf("|");
  while (separator >= 0 && isEscaped(line, separator)) separator = line.indexOf("|", separator + 1);
  return separator;
}

/** Keep tables and their containing list items together when splitting around images. */
export function markdownTableLineRanges(
  markdown: string,
): ReadonlyArray<readonly [number, number]> {
  if (!markdown.includes("-")) return [];
  const ranges: Array<readonly [number, number]> = [];
  const containsTable = (node: MarkdownNode): boolean =>
    node.type === "table" || ("children" in node && node.children.some(containsTable));
  const visit = (node: MarkdownNode) => {
    if (
      (node.type === "table" || (node.type === "listItem" && containsTable(node))) &&
      node.position
    ) {
      ranges.push([node.position.start.line - 1, node.position.end.line - 1]);
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(parse(markdown));
  return ranges;
}

/** md4c needs explicit table boundaries and a pipe in aligned one-column delimiters. */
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
const blocksNativeAutolink = (text: string | undefined) =>
  text !== undefined && /[^\0-\x7f\s]/u.test(text);

function mayNeedNativeAutolinks(markdown: string): boolean {
  if (!/[^\0-\x7f]/u.test(markdown)) return false;
  // A bare URL matches its source and contains no whitespace. Let the parser decide
  // where it ends if any non-ASCII text follows the scheme before the next space.
  for (const match of markdown.matchAll(/https?:\/\/\S*/gi)) {
    if (blocksNativeAutolink(markdown[match.index - 1]) || blocksNativeAutolink(match[0])) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps bare URLs that touch CJK text or full-width punctuation as `<url>` so md4c links them,
 * ending each where web does.
 */
function markdownWithNativeAutolinks(markdown: string): string {
  if (!mayNeedNativeAutolinks(markdown)) return markdown;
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
  return transformNativeMarkdown(markdownForNativeParsing(markdown), fileLink, true);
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
        const url = href
          .replace(/[\\&|]/g, "\\$&")
          .replace(/</g, "%3C")
          .replace(/>/g, "%3E");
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

function proseText(node: MarkdownNode, skipMath: boolean): string {
  if (node.type === "text") return node.value;
  if (node.type === "inlineCode" || node.type === "code") return " ";
  if (node.type === "math") return ` ${node.value} `;
  if (node.type === "inlineMath") {
    const inline = mathKind(String(node.data?.hProperties?.className)) === "inline";
    return skipMath && inline ? " " : node.value;
  }
  if (!("children" in node)) return "";
  const text = node.children.map((child) => proseText(child, skipMath)).join("");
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
export function markdownWithTextDirection(markdown: string, math = false): string {
  // The parser decodes numeric character references, which can spell right-to-left letters.
  if (
    !hasRightToLeftLetter(markdown) &&
    !(markdown.includes("&#") && hasRightToLeftLetter(decodeHtmlEntities(markdown)))
  ) {
    return markdown;
  }
  const edits: MarkdownEdit[] = [];
  const root = math && mayContainMath(markdown) ? parseMarkdownWithMath(markdown) : parse(markdown);
  for (const block of root.children) {
    if (block.type === "code" || block.type === "html") continue;
    const direction =
      textDirection(proseText(block, true)) ?? textDirection(proseText(block, false));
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
  return applyMarkdownEdits(markdown, edits);
}
