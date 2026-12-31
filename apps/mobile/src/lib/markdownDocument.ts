import type { Root, RootContent } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";
import {
  absoluteFilePathMatches,
  decodeMarkdownString,
  inlineCodeFileLinkRegexFor,
  isInlineCodeFileLink,
  mayHaveProseFilePath,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import {
  markdownWithNativeAutolinks,
  mayHoldNativeMath,
  nativeAutolinkEdit,
  needsOwnAutolinkParse,
} from "@t3tools/shared/markdownNativeAutolinks";
import { isWindowsAbsolutePath, isWindowsDrivePath } from "@t3tools/shared/path";
import { mayContainMath } from "@t3tools/shared/markdownDisplayMath";
import { mathKind, parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import { taskListMarkerOffset } from "@t3tools/shared/markdownTaskEdits";
import { hasOwnIsolates, quoteIsolateEdits } from "@t3tools/shared/markdownQuoteIsolates";
import {
  DIRECTION_MARK,
  hasRightToLeftLetter,
  textDirection,
  unquotedDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import { scriptNumber } from "@t3tools/shared/scriptNumber";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);
export type MarkdownNode = Root | RootContent;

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

function isLineContinuation(source: string, offset: number): boolean {
  return (
    offset > 0 &&
    (source[offset - 1] === "\n" || (source[offset - 1] === "\r" && source[offset] !== "\n"))
  );
}

function sliceWithEdits(
  source: string,
  start: number,
  end: number,
  edits: readonly MarkdownEdit[],
  transform?: (part: string, atLineStart: boolean) => string,
): string {
  const map = (sliceStart: number, sliceEnd: number) => {
    const part = source.slice(sliceStart, sliceEnd);
    return transform ? transform(part, isLineContinuation(source, sliceStart)) : part;
  };
  if (edits.length === 0) return map(start, end);
  const parts: string[] = [];
  let offset = start;
  // AST traversal emits disjoint edits in source order.
  for (const edit of edits) {
    parts.push(map(offset, edit.start), edit.content);
    offset = edit.end;
  }
  parts.push(map(offset, end));
  return parts.join("");
}

function applyMarkdownEdits(markdown: string, edits: MarkdownEdit[]): string {
  if (edits.length === 0) return markdown;
  const [bom, source] = splitLeadingBom(markdown);
  return `${bom}${sliceWithEdits(source, 0, source.length, edits)}`;
}

function headingBody(text: string): string {
  return text
    .replace(/(?:[ \t]*(?:\r\n?|\n))+[ \t]*/g, " ")
    .trim()
    .replace(/(^|[ \t])(#+)$/, "$1\\$2");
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

/** One replacement per tag, taken in order; a cursor because `shift` copies a large array. */
type TagReplacements = { readonly pending: readonly string[]; next: number };

function nextReplacement(replacements: TagReplacements): string {
  return replacements.pending[replacements.next++] ?? "";
}

/** Replacements for the anchor tags, how many emitted links are open, and whether the label's output ends a line. */
type AnchorState = TagReplacements & { open: number; lineEnd?: boolean };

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

// A blank line inside a link label would end the paragraph before its "]", so after a line end
// the label drops the whitespace and writes a `<br>` as a `\` break, which is not blank.
function labelOutput(output: string, anchors: AnchorState): string {
  const label = anchors.lineEnd ? output.replace(/^[ \t\r\n]+$|^(?:[ \t]*[\r\n])+/, "") : output;
  if (label) anchors.lineEnd = /[\r\n][ \t]*$/.test(label);
  return label;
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

const SCRIPT_TAG = /^<(\/?)(sup|sub)[\s/>]/i;

function scriptPair(openTag: string, closeTag: string, text: string): string | null {
  const open = SCRIPT_TAG.exec(openTag);
  const close = SCRIPT_TAG.exec(closeTag);
  if (!open || open[1] || /\/\s*>$/.test(openTag) || !close || !close[1]) return null;
  const name = open[2]!.toLowerCase();
  return close[2]!.toLowerCase() === name ? scriptNumber(name, text) : null;
}

const RUBY_TAG = /^<\/?(?:ruby|rt|rp)[\s/>]/i;

/**
 * Brackets each `<rt>` reading of a `<ruby>` that has no `<rp>` fallback, so the reading stays
 * apart from its base text. An `<rp>` already supplies its own brackets as kept text.
 */
function rubyMarkdown(tags: readonly string[]): TagReplacements {
  const replacements = tags.map(() => "");
  let ruby: { readings: number[]; fallback: boolean; reading?: number } | undefined;
  tags.forEach((tag, index) => {
    const name = /^<\/?([a-z]+)/i.exec(tag)![1]!.toLowerCase();
    const closing = tag[1] === "/";
    if (name === "ruby" && !closing) ruby = { readings: [], fallback: false };
    if (!ruby) return;
    if (name === "rp") ruby.fallback = true;
    if (name === "rt" && !closing) ruby.reading = index;
    // `</ruby>` also ends a reading whose `</rt>` was omitted.
    if (closing && name !== "rp" && ruby.reading !== undefined) {
      ruby.readings.push(ruby.reading, index);
      ruby.reading = undefined;
    }
    if (name !== "ruby" || !closing) return;
    if (!ruby.fallback)
      ruby.readings.forEach((tagIndex, position) => {
        replacements[tagIndex] = position % 2 ? ")" : " (";
      });
    ruby = undefined;
  });
  return { pending: replacements, next: 0 };
}

const RUBY_TAGS = /(?:<\/?(?:ruby|rt|rp)(?:[\s/][^>]*)?>)*/iy;

// A space before a closing `**`, `*` or `~~` would stop it closing, and so would `)` before
// a letter, so a zero-width space stands between them.
function readingEnd(text: string, index: number, following?: { text: string; index: number }) {
  RUBY_TAGS.lastIndex = index;
  RUBY_TAGS.test(text);
  if (RUBY_TAGS.lastIndex >= text.length && following)
    return readingEnd(following.text, following.index);
  const next = text[RUBY_TAGS.lastIndex];
  if (next === undefined || /\s/.test(next)) return ")";
  return /[*_~]/.test(next) ? ")\u200B" : ") ";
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
  // Both lists ascend and the ranges are disjoint, so one cursor walks them together.
  let rangeIndex = 0;
  return tags.filter((tag) => {
    while (codeRanges[rangeIndex] && codeRanges[rangeIndex]!.end <= tag.index) rangeIndex += 1;
    return !(codeRanges[rangeIndex] && tag.index >= codeRanges[rangeIndex]!.start);
  });
}

/**
 * Called only for parsed HTML nodes, so Markdown code examples keep their literal tags.
 * `anchors` is shared across sibling inline HTML nodes because each of those carries a single tag.
 */
export function markdownHtmlContent(
  content: string,
  options: {
    readonly anchors?: AnchorState;
    readonly ruby?: TagReplacements;
    /** Where the source continues after `content`. */
    readonly following?: { text: string; index: number };
    readonly inTableCell?: boolean;
    readonly inLink?: boolean;
    readonly inline?: boolean;
    readonly blockBreak?: string;
    readonly suppressCenterBreak?: boolean;
    /** Converts only numeric `<sup>` and `<sub>` pairs; every other tag stays. */
    readonly scriptsOnly?: boolean;
    /** `markdownHtmlTags(content)`, when the caller already has it. */
    readonly tags?: readonly RegExpExecArray[];
  } = {},
): string {
  const tags = options.tags ?? markdownHtmlTags(content);
  const anchors =
    options.anchors ??
    anchorMarkdown(tags.map((tag) => tag[0]).filter((tag) => ANCHOR_TAG.test(tag)));
  const ruby =
    options.ruby ?? rubyMarkdown(tags.map((tag) => tag[0]).filter((tag) => RUBY_TAG.test(tag)));
  // Kept as non-empty parts: reading the end of a `+=`-built string makes V8 copy all of it.
  const result: string[] = [];
  const append = (part: string) => {
    if (part) result.push(part);
  };
  let headingStart: number | undefined;
  const closeHeading = (closingBreak: string) => {
    if (headingStart === undefined) return;
    const body = headingBody(result.splice(headingStart + 1).join(""));
    if (body) {
      append(body);
      append(closingBreak);
    } else {
      const stripped = result[headingStart]!.replace(/#{1,6} $/, "");
      if (stripped) result[headingStart] = stripped;
      else result.pop();
    }
    headingStart = undefined;
  };
  let end = 0;
  for (let index = 0; index < tags.length; index += 1) {
    const match = tags[index]!;
    const text = content.slice(end, match.index);
    append(anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
    const closing = tags[index + 1];
    const scripted = closing
      ? scriptPair(
          match[0],
          closing[0],
          decodeMarkdownString(content.slice(match.index + match[0].length, closing.index)),
        )
      : null;
    if (scripted !== null) {
      append(anchors.open > 0 ? labelOutput(scripted, anchors) : scripted);
      end = closing!.index + closing![0].length;
      index += 1;
      continue;
    }
    if (options.scriptsOnly) {
      append(match[0]);
      end = match.index + match[0].length;
      continue;
    }
    const rawTag = match[0];
    end = match.index + rawTag.length;
    const headingOpen =
      !options.inTableCell && !options.inline && anchors.open === 0 && !/\/\s*>$/.test(rawTag)
        ? /^<h([1-6])(?=[\s/>])/i.exec(rawTag)
        : null;
    if (headingOpen) {
      closeHeading("\n\n");
      headingStart =
        result.push(
          `${result.length > 0 || options.inline ? "\n\n" : ""}${"#".repeat(Number(headingOpen[1]))} `,
        ) - 1;
      continue;
    }
    if (headingStart !== undefined && anchors.open === 0 && /^<\/h[1-6][\s>]/i.test(rawTag)) {
      closeHeading("\n\n");
      continue;
    }
    let replacement = htmlTagMarkdown(rawTag, anchors, ruby, options);
    if (replacement === ")" && RUBY_TAG.test(rawTag))
      replacement = readingEnd(content, end, options.following);
    if (replacement === "[" && partsEndInBang(result))
      result[result.length - 1] = `${result.at(-1)!.slice(0, -1)}\\!`;
    append(
      anchors.open > 0
        ? labelOutput(
            // A block tag's lone space is dropped here, but a `<br>` needs both spaces of "  \n".
            /[\s[]/.test(result.at(-1)?.at(-1) ?? "")
              ? replacement.replace(/^ (?! )/, "")
              : replacement,
            anchors,
          )
        : replacement,
    );
  }
  const text = content.slice(end);
  append(anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
  closeHeading("");
  return result.join("");
}

/** `bangBefore` at the end of the joined parts, without joining them. */
function partsEndInBang(parts: readonly string[]): boolean {
  if (parts.at(-1)?.at(-1) !== "!") return false;
  let backslashes = 0;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]!;
    let position = part.length - (index === parts.length - 1 ? 2 : 1);
    while (position >= 0 && part[position] === "\\") {
      backslashes += 1;
      position -= 1;
    }
    if (position >= 0) break;
  }
  return backslashes % 2 === 0;
}

function htmlTagMarkdown(
  tag: string,
  anchors: AnchorState,
  ruby: TagReplacements,
  options: {
    readonly inTableCell?: boolean;
    readonly inLink?: boolean;
    readonly blockBreak?: string;
    readonly suppressCenterBreak?: boolean;
  },
): string {
  if (tag.startsWith("<!--")) return "";
  if (RUBY_TAG.test(tag)) return nextReplacement(ruby);
  if (ANCHOR_TAG.test(tag)) {
    const replacement = nextReplacement(anchors);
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
  const blockBreak =
    anchors.open > 0 || options.inLink
      ? " "
      : options.inTableCell
        ? cellBreak
        : (options.blockBreak ?? "\n\n");
  if (/^<summary\b/i.test(tag)) return `${blockBreak}**`;
  if (/^<\/summary\s*>/i.test(tag)) return `**${blockBreak}`;
  // An HTML parser reads `</br>` as `<br>`.
  if (/^<\/?br[\s/>]/i.test(tag))
    return options.inTableCell ? cellBreak : anchors.open > 0 && anchors.lineEnd ? "\\\n" : "  \n";
  if (/^<\/?center\b/i.test(tag)) return options.suppressCenterBreak ? "" : blockBreak;
  if (/^<\/?(?:p|div|details)\b/i.test(tag)) return blockBreak;
  return "";
}

const MAY_HOLD_HTML = /<(?:!--|\/?[a-z])/i;

/** Whether `markdownWithHtml` has raw HTML to rewrite: a tag or comment outside code. */
export function markdownHasHtml(markdown: string): boolean {
  if (!MAY_HOLD_HTML.test(markdown)) return false;
  const holdsHtml = (node: MarkdownNode): boolean =>
    node.type === "html" || ("children" in node && node.children.some(holdsHtml));
  return holdsHtml(parse(markdown));
}

function listItemContinuationPrefix(source: string, offset: number): string {
  let lineStart = offset;
  while (lineStart > 0 && source[lineStart - 1] !== "\n" && source[lineStart - 1] !== "\r") {
    lineStart -= 1;
  }
  let prefix = "";
  let col = 0;
  const line = source.slice(lineStart, offset);
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === ">") {
      prefix += "> ";
      col += 1;
      if (line[i + 1] === " ") {
        i += 1;
        col += 1;
      } else if (line[i + 1] === "\t") {
        const tabWidth = 4 - (col % 4);
        prefix += " ".repeat(tabWidth - 1);
        col += tabWidth;
        i += 1;
      }
    } else if (ch === "\t") {
      const tabWidth = 4 - (col % 4);
      prefix += " ".repeat(tabWidth);
      col += tabWidth;
    } else {
      prefix += " ";
      col += 1;
    }
  }
  const match = /^([-+*]|\d{1,9}[.)])([ \t]*)/.exec(source.slice(offset));
  if (!match) return prefix;
  const marker = match[1]!;
  const after = match[2]!;
  col += marker.length;
  let spacesWidth = 0;
  for (const ch of after) {
    const step = ch === "\t" ? 4 - (col % 4) : 1;
    spacesWidth += step;
    col += step;
  }
  const nextChar = source[offset + match[0].length];
  const emptyOrCode =
    nextChar === undefined || nextChar === "\n" || nextChar === "\r" || spacesWidth >= 5;
  const indent = marker.length + (emptyOrCode ? 1 : Math.max(1, spacesWidth));
  return prefix + " ".repeat(indent);
}

function prefixContainerLines(content: string, containerPrefix: string): string {
  if (!containerPrefix || !/[\r\n]/.test(content)) return content;
  const blankPrefix = containerPrefix.trimEnd();
  const lines = content.split(/(\r\n|\r|\n)/);
  for (let i = 2; i < lines.length; i += 2) {
    lines[i] = lines[i] ? `${containerPrefix}${lines[i]}` : blankPrefix;
  }
  return lines.join("");
}

function stripQuoteContinuationPrefixes(
  text: string,
  containerPrefix: string,
  atLineStart = false,
): string {
  if (!containerPrefix.includes(">") || (!atLineStart && !/[\r\n]/.test(text))) return text;
  const indents = containerPrefix
    .split(">")
    .slice(0, -1)
    .map(
      (segment, index) =>
        (index > 0 && segment.startsWith(" ") ? segment.slice(1) : segment).length,
    );
  const lines = text.split(/(\r\n|\r|\n)/);
  for (let lineIndex = atLineStart ? 0 : 2; lineIndex < lines.length; lineIndex += 2) {
    const line = lines[lineIndex]!;
    let i = 0;
    let col = 0;
    let carryCols = 0;
    for (const indent of indents) {
      let j = i;
      let nextCol = col;
      let wsCols = carryCols;
      while (j < line.length && (line[j] === " " || line[j] === "\t")) {
        const step = line[j] === "\t" ? 4 - (nextCol % 4) : 1;
        wsCols += step;
        nextCol += step;
        j += 1;
      }
      if (line[j] !== ">" || wsCols > indent + 3) break;
      j += 1;
      nextCol += 1;
      carryCols = 0;
      if (line[j] === " ") {
        j += 1;
        nextCol += 1;
      } else if (line[j] === "\t") {
        const tabWidth = 4 - (nextCol % 4);
        carryCols = tabWidth - 1;
        j += 1;
        nextCol += tabWidth;
      }
      i = j;
      col = nextCol;
    }
    if (i > 0) lines[lineIndex] = line.slice(i);
  }
  return lines.join("");
}

function hasVisibleFollowingSibling(children: readonly MarkdownNode[], fromIndex: number): boolean {
  for (let i = fromIndex; i < children.length; i += 1) {
    const sibling = children[i]!;
    if (sibling.type === "text") {
      if (sibling.value.trim().length > 0) return true;
    } else if (sibling.type === "html") {
      if (/^<img\b/i.test(sibling.value)) {
        if (attribute(sibling.value, "src")) return true;
      } else if (/^<\/?summary\b/i.test(sibling.value)) {
        return true;
      }
    } else if (sibling.type !== "break") {
      return true;
    }
  }
  return false;
}

export function markdownWithHtml(markdown: string): string {
  if (!MAY_HOLD_HTML.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (
    node: MarkdownNode,
    inTableCell: boolean,
    inLink: boolean,
    containerPrefix: string,
    inInlineHeading = false,
    inMarkdownLink = false,
    suppressCenterBreak = false,
  ) => {
    if (!("children" in node)) return;
    inTableCell ||= node.type === "tableCell";
    inMarkdownLink ||= node.type === "link" || node.type === "linkReference";
    suppressCenterBreak ||=
      node.type === "heading" ||
      node.type === "strong" ||
      node.type === "emphasis" ||
      node.type === "delete";
    const children: readonly MarkdownNode[] = node.children;
    // Inline HTML arrives one tag per node, so anchors and ruby parts pair across phrasing siblings.
    const phrasing = !(
      node.type === "root" ||
      node.type === "blockquote" ||
      node.type === "listItem" ||
      node.type === "footnoteDefinition"
    );
    const childTags = new Map<MarkdownNode, RegExpExecArray[]>();
    const siblingTags = phrasing
      ? children.flatMap((child) => {
          if (child.type !== "html") return [];
          const tags = markdownHtmlTags(child.value);
          childTags.set(child, tags);
          return tags.map((tag) => tag[0]);
        })
      : [];
    const anchors = phrasing
      ? anchorMarkdown(siblingTags.filter((tag) => ANCHOR_TAG.test(tag)))
      : undefined;
    const ruby = phrasing
      ? rubyMarkdown(siblingTags.filter((tag) => RUBY_TAG.test(tag)))
      : undefined;
    const canInlineHeading = node.type === "paragraph" && !inTableCell && !inLink;
    const blockBreak = containerPrefix
      ? `\n${containerPrefix.trimEnd()}\n${containerPrefix}`
      : "\n\n";
    const quoteCount = containerPrefix ? (containerPrefix.match(/>/g)?.length ?? 0) : 0;
    const nodeEnd = node.position?.end.offset ?? source.length;
    const consumeBreakContinuation = (from: number) => {
      let next = from + /^[ \t]*/.exec(source.slice(from, nodeEnd))![0].length;
      const br = /^(?:\r\n|\r|\n)/.exec(source.slice(next, nodeEnd));
      if (br) {
        const afterBr = next + br[0].length;
        const nextLine = source.slice(afterBr, nodeEnd);
        const strip =
          quoteCount > 0
            ? new RegExp(`^(?:[ \\t]*>){0,${quoteCount}}[ \\t]*`).exec(nextLine)![0]
            : /^[ \t]*/.exec(nextLine)![0];
        next = afterBr + strip.length;
      }
      return next;
    };
    let hasVisibleBefore = node.type !== "paragraph";
    let justEmittedBreak = false;
    let openHeading:
      | {
          readonly level: number;
          readonly start: number;
          readonly bodyStart: number;
          readonly editIndex: number;
          readonly needsLeadingBreak: boolean;
        }
      | undefined;
    const closeInlineHeading = (closeStart: number, closeEnd: number, hasTrailing: boolean) => {
      if (!openHeading) return;
      const bodyEdits = edits.splice(openHeading.editIndex);
      const body = headingBody(
        sliceWithEdits(
          source,
          openHeading.bodyStart,
          closeStart,
          bodyEdits,
          quoteCount > 0
            ? (part, atLineStart) =>
                stripQuoteContinuationPrefixes(part, containerPrefix, atLineStart)
            : undefined,
        ),
      );
      const leadingBreak = openHeading.needsLeadingBreak ? blockBreak : "";
      const closingBreak = hasTrailing ? blockBreak : "";
      const content = body
        ? `${leadingBreak}${"#".repeat(openHeading.level)} ${body}${closingBreak}`
        : hasTrailing
          ? leadingBreak
          : "";
      const end =
        hasTrailing && content.endsWith(blockBreak) ? consumeBreakContinuation(closeEnd) : closeEnd;
      edits.push({ start: openHeading.start, end, content });
      if (body) {
        hasVisibleBefore = true;
        justEmittedBreak = content.endsWith(blockBreak);
      } else if (content.endsWith(blockBreak)) {
        justEmittedBreak = true;
      }
      openHeading = undefined;
    };
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      const linkLabel = inLink || (anchors?.open ?? 0) > 0;
      const inHeading = inInlineHeading || openHeading !== undefined;
      if (child.type === "text") {
        if (child.value.trim().length > 0) {
          hasVisibleBefore = true;
          justEmittedBreak = false;
        }
        if (linkLabel && start !== undefined && end !== undefined) {
          const raw = source.slice(start, end);
          const text =
            inHeading && quoteCount > 0
              ? stripQuoteContinuationPrefixes(
                  raw,
                  containerPrefix,
                  isLineContinuation(source, start),
                )
              : raw;
          const escaped = escapeLinkLabel(text);
          const content = anchors?.open ? labelOutput(escaped, anchors) : escaped;
          if (content !== raw) edits.push({ start, end, content });
        }
        continue;
      }
      if (child.type !== "html") {
        if (anchors) anchors.lineEnd = child.type === "break";
        if (child.type !== "break") {
          hasVisibleBefore = true;
          justEmittedBreak = false;
        }
        let childPrefix = containerPrefix;
        if (child.type === "blockquote") {
          childPrefix = `${containerPrefix}> `;
        } else if (child.type === "listItem") {
          const itemStart = child.position?.start.offset;
          childPrefix =
            itemStart !== undefined
              ? listItemContinuationPrefix(source, itemStart)
              : `${containerPrefix}  `;
        } else if (child.type === "footnoteDefinition") {
          childPrefix = `${containerPrefix}    `;
        }
        visit(
          child,
          inTableCell,
          linkLabel,
          childPrefix,
          inHeading,
          inMarkdownLink,
          suppressCenterBreak,
        );
        continue;
      }
      const middle = children[index + 1];
      const closing = children[index + 2];
      const scripted =
        phrasing &&
        middle?.type === "text" &&
        closing?.type === "html" &&
        start !== undefined &&
        closing.position?.end.offset !== undefined &&
        childTags.get(child)?.[0]?.[0] === child.value &&
        childTags.get(closing)?.[0]?.[0] === closing.value
          ? scriptPair(child.value, closing.value, middle.value)
          : null;
      if (scripted !== null) {
        edits.push({
          start: start!,
          end: closing!.position!.end.offset!,
          content: anchors?.open ? labelOutput(scripted, anchors) : scripted,
        });
        hasVisibleBefore = true;
        justEmittedBreak = false;
        index += 2;
        continue;
      }
      const tags = childTags.get(child);
      if (
        canInlineHeading &&
        !linkLabel &&
        start !== undefined &&
        end !== undefined &&
        tags?.length === 1
      ) {
        const rawTag = tags[0]![0];
        const headingOpen = !/\/\s*>$/.test(rawTag) ? /^<h([1-6])(?=[\s/>])/i.exec(rawTag) : null;
        if (headingOpen) {
          closeInlineHeading(start, start, false);
          openHeading = {
            level: Number(headingOpen[1]),
            start,
            bodyStart: end,
            editIndex: edits.length,
            needsLeadingBreak: hasVisibleBefore && !justEmittedBreak,
          };
          continue;
        }
        if (openHeading && /^<\/h[1-6][\s>]/i.test(rawTag)) {
          closeInlineHeading(start, end, hasVisibleFollowingSibling(children, index + 1));
          continue;
        }
      }
      const following = end === undefined ? undefined : { text: source, index: end };
      const rawContent = markdownHtmlContent(child.value, {
        anchors,
        ruby,
        inTableCell,
        inLink: linkLabel || inMarkdownLink,
        inline: phrasing,
        blockBreak: phrasing ? (inHeading ? "\n" : blockBreak) : undefined,
        suppressCenterBreak,
        following,
        tags,
      });
      let content = !phrasing
        ? prefixContainerLines(
            containerPrefix
              ? rawContent.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "")
              : rawContent,
            containerPrefix,
          )
        : rawContent;
      if (start === undefined || end === undefined) continue;
      let editEnd = end;
      if (phrasing && !inTableCell && !linkLabel && !inMarkdownLink && !inHeading) {
        const hasTrailing =
          node.type !== "paragraph" || hasVisibleFollowingSibling(children, index + 1);
        if (content === blockBreak) {
          if (!hasVisibleBefore || justEmittedBreak || !hasTrailing) content = "";
        } else {
          if ((!hasVisibleBefore || justEmittedBreak) && content.startsWith(blockBreak)) {
            content = content.slice(blockBreak.length);
          }
          if (!hasTrailing && content.endsWith(blockBreak)) {
            content = content.slice(0, -blockBreak.length);
          }
        }
        if (content.endsWith(blockBreak)) {
          if (content !== blockBreak) hasVisibleBefore = true;
          justEmittedBreak = true;
          editEnd = consumeBreakContinuation(editEnd);
        } else if (content.length > 0) {
          hasVisibleBefore = true;
          justEmittedBreak = false;
        } else if (justEmittedBreak || (!hasVisibleBefore && rawContent === blockBreak)) {
          editEnd = consumeBreakContinuation(editEnd);
        }
      }
      // Text before an outermost link is never edited, so this edit cannot overlap another.
      if (content.startsWith("[") && !linkLabel && bangBefore(source, start))
        edits.push({ start: start - 1, end: start, content: "\\!" });
      edits.push({ start, end: editEnd, content });
    }
    if (openHeading) {
      if (node.position?.end.offset !== undefined) closeInlineHeading(nodeEnd, nodeEnd, false);
    }
  };
  visit(parse(markdown), false, false, "");
  return applyMarkdownEdits(markdown, edits);
}

export type MarkdownTextAlign = "left" | "center" | "right";

const MAY_HOLD_ALIGN = /<center\b|\balign\s*=/i;
const ALIGN_TAG =
  /^<(\/?)(center|div|p|h[1-6]|header|footer|section|article|figure|figcaption)(?=[\s/>])/i;

function parseTextAlign(tag: string, name: string): MarkdownTextAlign | undefined {
  if (name === "center") return "center";
  const value = attribute(tag, "align")?.trim().toLowerCase();
  return value === "left" || value === "center" || value === "right" ? value : undefined;
}

/** Splits top-level HTML alignment wrappers into segments so each keeps its native alignment. */
export function splitMarkdownAlignment(markdown: string): ReadonlyArray<{
  readonly markdown: string;
  readonly align: MarkdownTextAlign | undefined;
  readonly sourceOffset: number;
}> {
  if (!MAY_HOLD_ALIGN.test(markdown)) return [{ markdown, align: undefined, sourceOffset: 0 }];
  const [bom] = splitLeadingBom(markdown);
  const stack: Array<{ readonly tag: string; readonly align: MarkdownTextAlign | undefined }> = [];
  let activeAlign: MarkdownTextAlign | undefined;
  const segments: Array<{
    markdown: string;
    align: MarkdownTextAlign | undefined;
    sourceOffset: number;
  }> = [];
  let cursor = 0;
  const push = (end: number, align: MarkdownTextAlign | undefined) => {
    const start = cursor;
    const slice = markdown.slice(start, end);
    cursor = end;
    if (!slice.trim() || !markdownWithHtml(slice).trim()) return;
    const prev = segments.at(-1);
    if (prev && prev.align === align) prev.markdown += `\n\n${slice}`;
    else segments.push({ markdown: slice, align, sourceOffset: start });
  };
  const scanHtml = (
    node: Extract<MarkdownNode, { type: "html" }>,
    inline: boolean,
    tags: readonly RegExpExecArray[],
    anchors: AnchorState | undefined,
  ) => {
    if (node.position?.start.offset === undefined) return;
    const nodeStart = bom.length + node.position.start.offset;
    for (const tag of tags) {
      if (anchors && ANCHOR_TAG.test(tag[0])) {
        const replacement = nextReplacement(anchors);
        if (replacement === "[") {
          anchors.open += 1;
        } else if (replacement) {
          anchors.open -= 1;
          if (anchors.open === 0) {
            const nextAlign = stack.at(-1)?.align;
            if (nextAlign !== activeAlign) {
              push(nodeStart + tag.index + tag[0].length, activeAlign);
              activeAlign = nextAlign;
            }
          }
        }
        continue;
      }
      const match = ALIGN_TAG.exec(tag[0]);
      if (!match) continue;
      const closing = match[1] === "/";
      const name = match[2]!.toLowerCase();
      if (!closing && /\/\s*>$/.test(tag[0])) continue;
      const tagStart = nodeStart + tag.index;
      if (!closing) {
        if (inline && stack.length === 0) continue;
        const nextAlign = parseTextAlign(tag[0], name) ?? stack.at(-1)?.align;
        if ((anchors?.open ?? 0) === 0 && nextAlign !== activeAlign) {
          push(tagStart, activeAlign);
          activeAlign = nextAlign;
        }
        stack.push({ tag: name, align: nextAlign });
      } else if (stack.length > 0) {
        const matchIndex = stack.findLastIndex((entry) => entry.tag === name);
        if (matchIndex === -1) continue;
        stack.length = matchIndex;
        const nextAlign = stack.at(-1)?.align;
        if ((anchors?.open ?? 0) === 0 && nextAlign !== activeAlign) {
          push(tagStart + tag[0].length, activeAlign);
          activeAlign = nextAlign;
        }
      }
    }
  };
  const scan = (node: MarkdownNode) => {
    if (node.type !== "html") {
      if (stack.length > 0 && (node.type === "paragraph" || node.type === "heading")) {
        const childTags = new Map<MarkdownNode, RegExpExecArray[]>();
        const anchorTags: string[] = [];
        for (const child of node.children) {
          if (child.type !== "html") continue;
          const tags = markdownHtmlTags(child.value);
          childTags.set(child, tags);
          for (const tag of tags) if (ANCHOR_TAG.test(tag[0])) anchorTags.push(tag[0]);
        }
        const anchors = anchorTags.length > 0 ? anchorMarkdown(anchorTags) : undefined;
        for (const child of node.children) {
          if (child.type === "html") scanHtml(child, true, childTags.get(child)!, anchors);
        }
      }
      return;
    }
    const tags = markdownHtmlTags(node.value);
    const anchorTags = tags.map((tag) => tag[0]).filter((tag) => ANCHOR_TAG.test(tag));
    const anchors = anchorTags.length > 0 ? anchorMarkdown(anchorTags) : undefined;
    scanHtml(node, false, tags, anchors);
  };
  for (const node of parse(markdown).children) scan(node);
  push(markdown.length, activeAlign);
  return segments.some((s) => s.align !== undefined)
    ? segments
    : [{ markdown, align: undefined, sourceOffset: 0 }];
}

/** Number of native-toggleable GFM task items in `markdown`, matching `markdownTaskMarkerOffset`. */
export function markdownTaskItemCount(markdown: string): number {
  if (!/\[[ xX]\]/.test(markdown)) return 0;
  const [, source] = splitLeadingBom(markdown);
  let count = 0;
  const visit = (node: MarkdownNode) => {
    if (node.type === "listItem") {
      const first = node.children[0];
      const emptyTask =
        first?.type === "paragraph" &&
        /^\[[ xX]\][ \t]*$/.test(
          source.slice(first.position?.start.offset, first.position?.end.offset),
        );
      const start = node.position?.start.offset;
      const offset = start === undefined ? null : taskListMarkerOffset(source, start);
      if (
        (typeof node.checked === "boolean" || emptyTask) &&
        start !== undefined &&
        offset !== null &&
        !/[\r\n]/.test(source.slice(start, offset))
      ) {
        count += 1;
      }
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parse(markdown));
  return count;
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

/**
 * Whether inline code and prose may hold file paths to link. Each is one check of the whole text
 * that decides for all of it, so text prepared in pieces passes every piece the document's.
 */
export interface FileLinkChecks {
  readonly inlineCode: boolean;
  readonly prose: boolean;
}

/** `markdown` is as `markdownForNativeParsing` returns it. */
export function fileLinkChecks(markdown: string, fileLink: RegExp): FileLinkChecks {
  let inlineCode = false;
  for (const [, code] of markdown.matchAll(INLINE_CODE_SPAN)) {
    if (
      isInlineCodeFileLink(code!.replace(INLINE_CODE_SOURCE_CONTINUATION, " ").trim(), fileLink)
    ) {
      inlineCode = true;
      break;
    }
  }
  // The host's drive path capability is in which inline code pattern the caller chose.
  const drivePaths = fileLink !== inlineCodeFileLinkRegexFor(false);
  return { inlineCode, prose: mayHaveProseFilePath(markdown, drivePaths) };
}

/** Links file paths, and writes bare URLs as `<url>` for md4c (see markdownNativeAutolinks). */
export function markdownWithInlineFileLinks(
  markdown: string,
  fileLink: RegExp,
  documentChecks?: FileLinkChecks,
): string {
  return transformNativeMarkdown(markdown, fileLink, false, true, documentChecks);
}

function transformNativeMarkdown(
  input: string,
  fileLink: RegExp | undefined,
  tableBreaks: boolean,
  autolinks: boolean,
  documentChecks?: FileLinkChecks,
): string {
  // Wrapping URLs in the tree the other edits use saves a parse; only CJK text needs its own.
  const ownAutolinkParse = autolinks && needsOwnAutolinkParse(input);
  const markdown = ownAutolinkParse ? markdownWithNativeAutolinks(input) : input;
  const linkUrls = autolinks && !ownAutolinkParse && /https?:\/\//i.test(markdown);
  const breakTables = tableBreaks && mayHaveTableUnderText(markdown);
  const checks = fileLink ? fileLinkChecks(markdown, fileLink) : undefined;
  const linkFiles =
    checks !== undefined && (checks.inlineCode || documentChecks?.inlineCode === true);
  const linkProseFiles = checks !== undefined && (checks.prose || documentChecks?.prose === true);
  const drivePaths = fileLink !== inlineCodeFileLinkRegexFor(false);
  if (!linkFiles && !linkProseFiles && !breakTables && !linkUrls) return markdown;
  // Without a tree an earlier pass already parsed, URL-only edits go through the shared rewriter,
  // which reparses only what a streaming reply added.
  if (!linkFiles && !linkProseFiles && !breakTables && lastParse?.markdown !== markdown)
    return markdownWithNativeAutolinks(markdown);
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  const fileEdits: MarkdownEdit[] = [];
  let rewritesPipe = false;
  const visit = (node: MarkdownNode, math = false) => {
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
      for (const { index, path, href } of absoluteFilePathMatches(raw, drivePaths)) {
        // Source offsets stay valid for paths whose own text needs no Markdown decoding. A drive
        // path's `\` is a separator, never an escape.
        if (raw !== node.value && (isWindowsDrivePath(path) ? /&/ : /[\\&]/).test(path)) continue;
        const escape = (text: string) => text.replace(/[\\[\]&]/g, "\\$&");
        const edit = {
          start: start + index,
          end: start + index + path.length,
          content: `[${escape(path)}](<${escape(href)}>)`,
        };
        edits.push(edit);
        fileEdits.push(edit);
      }
    } else if (node.type !== "link" && node.type !== "linkReference" && "children" in node) {
      const inMath = math || (linkUrls && mayHoldNativeMath(node, source));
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
        const urlEdit =
          linkUrls && !inMath && child.type === "link"
            ? nativeAutolinkEdit(child, node.children[index + 1], source)
            : null;
        if (urlEdit) {
          edits.push(urlEdit);
          fileEdits.push(urlEdit);
        }
        visit(child, inMath);
      });
    }
  };
  visit(parse(markdown));
  // Rewritten pipes can change table structure, so preserve the original pass ordering.
  if (breakTables && rewritesPipe)
    return markdownWithTableBreaks(applyMarkdownEdits(markdown, fileEdits));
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
  return transformNativeMarkdown(markdown, undefined, true, false);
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

export function markdownForNativeParsing(markdown: string): string {
  return markdownWithImageParagraphs(normalizedMarkdown(markdown));
}

export function parseMarkdownDocument(markdown: string): Root {
  return parser.parse(normalizedMarkdown(markdown));
}

export function markdownForNativeRendering(
  markdown: string,
  fileLink: RegExp | undefined,
  documentChecks?: FileLinkChecks,
): string {
  return transformNativeMarkdown(
    markdownForNativeParsing(markdown),
    fileLink,
    true,
    true,
    documentChecks,
  );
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

// Like web, an inline formula only counts when the prose around it gives no direction.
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

/** The isolates of each paragraph in `block`, or null unless all `quoteCount` quotes get them. */
function blockIsolates(
  block: MarkdownNode,
  source: string,
  direction: TextDirection,
  quoteCount: number,
): ReadonlyMap<MarkdownNode, ReadonlyArray<MarkdownEdit>> | null {
  const edits = new Map<MarkdownNode, ReadonlyArray<MarkdownEdit>>();
  let count = 0;
  const visit = (node: MarkdownNode): boolean => {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      const found = quoteIsolateEdits(node, source, direction);
      if (found === null) return false;
      edits.set(node, found);
      count += found.length / 2;
      return true;
    }
    return !("children" in node) || node.children.every(visit);
  };
  return visit(block) && count === quoteCount ? edits : null;
}

/**
 * The native renderer gives each paragraph the direction of its first letter, so an Arabic
 * line that opens with an English name renders left to right. Like the web's
 * `rehypeTextDirection`, each top-level block follows the majority of its words, and a
 * paragraph whose first letter disagrees gets a direction mark that the renderer reads first.
 */
export function markdownWithTextDirection(
  markdown: string,
  math = false,
  isolateQuotes = !hasOwnIsolates(markdown),
): string {
  // The parser decodes numeric character references, which can spell right-to-left letters.
  if (
    !hasRightToLeftLetter(markdown) &&
    !(markdown.includes("&#") && hasRightToLeftLetter(decodeHtmlEntities(markdown)))
  ) {
    return markdown;
  }
  const edits: MarkdownEdit[] = [];
  const root = math && mayContainMath(markdown) ? parseMarkdownWithMath(markdown) : parse(markdown);
  const [, source] = splitLeadingBom(markdown);
  for (const block of root.children) {
    if (block.type === "code" || block.type === "html") continue;
    let text = proseText(block, true);
    let { direction, quotes } = unquotedDirection(text);
    if (!direction) {
      text = proseText(block, false);
      ({ direction, quotes } = unquotedDirection(text));
    }
    if (!direction) continue;
    const isolates =
      isolateQuotes && quotes.length > 0
        ? blockIsolates(block, source, direction, quotes.length)
        : null;
    const blockDirection =
      quotes.length > 0 && !isolates ? (textDirection(text) ?? direction) : direction;
    const mark = (node: MarkdownNode) => {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
        const offset = firstLeafOffset(node);
        const first = renderedText(node).match(/\p{L}/u)?.[0];
        if (offset !== undefined && first && textDirection(first) !== blockDirection) {
          edits.push({ start: offset, end: offset, content: DIRECTION_MARK[blockDirection] });
        }
        edits.push(...(isolates?.get(node) ?? []));
        return;
      }
      if ("children" in node) node.children.forEach(mark);
    };
    mark(block);
  }
  return applyMarkdownEdits(markdown, edits);
}
