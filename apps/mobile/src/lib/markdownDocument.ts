import type { Root, RootContent } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";
import {
  absoluteFilePathMatches,
  inlineCodeFileLinkRegexFor,
  isInlineCodeFileLink,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import {
  markdownWithNativeAutolinks,
  mayHoldNativeMath,
  nativeAutolinkEdit,
  needsOwnAutolinkParse,
} from "@t3tools/shared/markdownNativeAutolinks";
import { isWindowsAbsolutePath, isWindowsDrivePath } from "@t3tools/shared/path";
import { mathKind, mayContainMath, parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import { DIRECTION_MARK, hasRightToLeftLetter, textDirection } from "@t3tools/shared/textDirection";

const parser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkKeepWindowsProsePaths);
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
  let end = 0;
  for (const match of tags) {
    const text = content.slice(end, match.index);
    append(anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
    let replacement = htmlTagMarkdown(match[0], anchors, ruby, options);
    if (replacement === ")" && RUBY_TAG.test(match[0]))
      replacement = readingEnd(content, match.index + match[0].length, options.following);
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
    end = match.index + match[0].length;
  }
  const text = content.slice(end);
  append(anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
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
  options: { readonly inTableCell?: boolean },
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
  const blockBreak = anchors.open > 0 ? " " : options.inTableCell ? cellBreak : "\n\n";
  if (/^<summary\b/i.test(tag)) return `${blockBreak}**`;
  if (/^<\/summary\s*>/i.test(tag)) return `**${blockBreak}`;
  // An HTML parser reads `</br>` as `<br>`.
  if (/^<\/?br[\s/>]/i.test(tag))
    return options.inTableCell ? cellBreak : anchors.open > 0 && anchors.lineEnd ? "\\\n" : "  \n";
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

export function markdownWithHtml(markdown: string): string {
  if (!MAY_HOLD_HTML.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (node: MarkdownNode, inTableCell: boolean, inLink: boolean) => {
    if (!("children" in node)) return;
    inTableCell ||= node.type === "tableCell";
    const children: readonly MarkdownNode[] = node.children;
    // Inline HTML arrives one tag per node, so anchors and ruby parts pair across phrasing siblings.
    const phrasing = !(
      node.type === "root" ||
      node.type === "blockquote" ||
      node.type === "listItem"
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
    for (const child of children) {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      const linkLabel = inLink || (anchors?.open ?? 0) > 0;
      if (child.type === "text") {
        if (linkLabel && start !== undefined && end !== undefined) {
          const escaped = escapeLinkLabel(source.slice(start, end));
          const content = anchors?.open ? labelOutput(escaped, anchors) : escaped;
          if (content !== source.slice(start, end)) edits.push({ start, end, content });
        }
        continue;
      }
      if (child.type !== "html") {
        if (anchors) anchors.lineEnd = child.type === "break";
        visit(child, inTableCell, linkLabel);
        continue;
      }
      const following = end === undefined ? undefined : { text: source, index: end };
      const content = markdownHtmlContent(child.value, {
        anchors,
        ruby,
        inTableCell,
        following,
        tags: childTags.get(child),
      });
      if (start === undefined || end === undefined) continue;
      // Text before an outermost link is never edited, so this edit cannot overlap another.
      if (content.startsWith("[") && !linkLabel && bangBefore(source, start))
        edits.push({ start: start - 1, end: start, content: "\\!" });
      edits.push({ start, end, content });
    }
  };
  visit(parse(markdown), false, false);
  return applyMarkdownEdits(markdown, edits);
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
  return { inlineCode, prose: absoluteFilePathMatches(markdown, drivePaths).length > 0 };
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
      for (const { index, path } of absoluteFilePathMatches(raw, drivePaths)) {
        // Source offsets stay valid for paths whose own text needs no Markdown decoding. A drive
        // path's `\` is a separator, never an escape.
        if (raw !== node.value && (isWindowsDrivePath(path) ? /&/ : /[\\&]/).test(path)) continue;
        const escaped = path.replace(/[\\[\]&]/g, "\\$&");
        const edit = {
          start: start + index,
          end: start + index + path.length,
          // A path in prose holds no escapes: `%20` in it is part of the file's name.
          content: `[${escaped}](<${escaped.replaceAll("%", "%25")}>)`,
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
    .use(remarkGfm, { singleTilde: false })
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
  latexMath = false,
): string {
  const rendered = transformNativeMarkdown(
    markdownForNativeParsing(markdown),
    fileLink,
    true,
    true,
    documentChecks,
  );
  return markdownWithLiteralTildes(rendered, latexMath);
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

// GFM's literal autolink transform can drop text positions. Keep the source offsets and
// let the native URL rules below handle links the earlier HTTP pass did not wrap.
function remarkWithoutAutolinkLiterals(this: Processor) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({
    disable: { null: ["wwwAutolink", "protocolAutolink", "emailAutolink"] },
  });
  data.fromMarkdownExtensions = data.fromMarkdownExtensions?.flatMap((extension) => {
    const keep = (item: { enter?: object | null | undefined }) =>
      !(item.enter && "literalAutolink" in item.enter);
    if (Array.isArray(extension)) return [extension.filter(keep)];
    return keep(extension) ? [extension] : [];
  });
}

function remarkInlineOnly(this: Processor) {
  (this.data().micromarkExtensions ??= []).push({
    disable: {
      null: [
        "blockQuote",
        "codeFenced",
        "codeIndented",
        "definition",
        "gfmTable",
        "headingAtx",
        "htmlFlow",
        "list",
        "setextUnderline",
        "thematicBreak",
      ],
    },
  });
}

const literalTildeParser = parser().use(remarkWithoutAutolinkLiterals);
const inlineLiteralTildeParser = literalTildeParser().use(remarkInlineOnly);

interface OffsetRange {
  readonly start: number;
  readonly end: number;
}

// Most queries follow the source order. A link label can start a new scan within a block.
function rangesContain(ranges: readonly OffsetRange[]): (offset: number) => boolean {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let next = 0;
  let end = 0;
  let lastOffset = -1;
  return (offset) => {
    if (offset < lastOffset) {
      next = 0;
      end = 0;
    }
    lastOffset = offset;
    while (sorted[next] && sorted[next]!.start <= offset) {
      end = Math.max(end, sorted[next]!.end);
      next += 1;
    }
    return offset < end;
  };
}

const ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const ANGLE_AUTOLINK_START =
  /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s\x00-\x1f]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/;

// enrmrkd.c treats runs longer than CODESPAN_MARK_MAXLEN as prose.
const MAX_CODE_SPAN_TICKS = 32;
const LONG_BACKTICKS = "`".repeat(MAX_CODE_SPAN_TICKS + 1);

function scanCodeSpanEnd(
  source: string,
  start: number,
  limit: number,
  missingLengths: Set<number>,
): { readonly ticks: number; readonly close: number } {
  let ticks = 1;
  while (start + ticks < limit && source[start + ticks] === "`") ticks += 1;
  if (ticks > MAX_CODE_SPAN_TICKS || missingLengths.has(ticks)) return { ticks, close: -1 };
  let search = start + ticks;
  while (search < limit) {
    if (source[search] === "`") {
      let len = 1;
      while (search + len < limit && source[search + len] === "`") len += 1;
      if (len === ticks) return { ticks, close: search + len };
      search += len;
    } else {
      search += 1;
    }
  }
  missingLengths.add(ticks);
  return { ticks, close: -1 };
}

function matchAngleAutolinkEnd(source: string, start: number, limit: number): number {
  const match = ANGLE_AUTOLINK_START.exec(source.slice(start, limit));
  return match ? start + match[0].length : -1;
}

// md4c pairs code, angle links and bracket math left to right before splitting a table
// at pipes. Remark may already have split a single span across several cells.
function nativeAtomicSpans(
  source: string,
  rangeStart: number,
  rangeEnd: number,
  latexMath: boolean,
): OffsetRange[] {
  const ranges: OffsetRange[] = [];
  const missingBackticks = new Set<number>();
  const missingBracketClosers = new Set<string>();
  let index = rangeStart;
  while (index < rangeEnd) {
    const ch = source[index]!;
    if (ch === "\\" && index + 1 < rangeEnd) {
      const next = source[index + 1]!;
      if (latexMath && (next === "(" || next === "[")) {
        const closer = next === "(" ? ")" : "]";
        if (!missingBracketClosers.has(closer)) {
          let scan = index + 2;
          let found = -1;
          while (scan + 1 < rangeEnd) {
            if (source[scan] === "\\") {
              const escaped = source[scan + 1]!;
              if (escaped === closer) {
                found = scan + 2;
                break;
              }
              scan += escaped === "\r" || escaped === "\n" ? 1 : 2;
            } else {
              scan += 1;
            }
          }
          if (found !== -1) {
            ranges.push({ start: index, end: found });
            index = found;
            continue;
          }
          missingBracketClosers.add(closer);
        }
      }
      index += ASCII_PUNCT.test(next) ? 2 : 1;
      continue;
    }
    if (ch === "`") {
      const { ticks, close } = scanCodeSpanEnd(source, index, rangeEnd, missingBackticks);
      if (close !== -1) {
        ranges.push({ start: index, end: close });
        index = close;
      } else {
        index += ticks;
      }
      continue;
    }
    if (ch === "<") {
      const autolinkEnd = matchAngleAutolinkEnd(source, index, rangeEnd);
      if (autolinkEnd !== -1) {
        ranges.push({ start: index, end: autolinkEnd });
        index = autolinkEnd;
        continue;
      }
    }
    index += 1;
  }
  return ranges;
}

interface NativeSpoilerBounds {
  readonly openerEnds: ReadonlySet<number>;
  readonly closerStarts: ReadonlySet<number>;
}

// md4c pairs dollar math and spoilers separately in each label and table cell.
// Closing emphasis or a spoiler discards unmatched openers inside it.
function analyzeNativeInlineSpans(
  source: string,
  scope: MarkdownNode,
  latexMath: boolean,
  atomicContains?: (offset: number) => boolean,
): {
  readonly dollarMathContains?: (offset: number) => boolean;
  readonly spoilers?: NativeSpoilerBounds;
  readonly invalidatedSpans?: ReadonlySet<MarkdownNode>;
} {
  const dollarRanges: OffsetRange[] = [];
  const spoilerPairs: Array<{ readonly openerStart: number; readonly closerStart: number }> = [];
  const openers: Array<{ start: number; value: string }> = [];
  const resolvedSpanOpeners: Array<{ readonly node: MarkdownNode; readonly start: number }> = [];
  const invalidatedSpans = new Set<MarkdownNode>();
  let spoilerOpener: number | undefined;
  const inTableRow = scope.type === "tableRow";
  const scopeEnd = scope.position?.end.offset ?? source.length;
  const boundary = /[\s\p{P}\p{S}]/u;

  const popAfter = (spanStart: number) => {
    while (openers.length > 0 && openers.at(-1)!.start >= spanStart) openers.pop();
    while (resolvedSpanOpeners.length > 0 && resolvedSpanOpeners.at(-1)!.start >= spanStart) {
      invalidatedSpans.add(resolvedSpanOpeners.pop()!.node);
    }
    if (spoilerOpener !== undefined && spoilerOpener >= spanStart) spoilerOpener = undefined;
  };

  const handlePipeRun = (runStart: number, runLength: number) => {
    if (runLength === 2) {
      if (spoilerOpener !== undefined) {
        spoilerPairs.push({ openerStart: spoilerOpener, closerStart: runStart });
        popAfter(spoilerOpener);
        spoilerOpener = undefined;
      } else {
        spoilerOpener = runStart;
      }
    } else if (inTableRow) {
      popAfter(0);
    }
  };

  const pipeRunEnd = (start: number) => {
    let end = start;
    while (end < scopeEnd && source[end] === "|") {
      if (atomicContains?.(end)) break;
      end += 1;
    }
    return end;
  };

  let cursor = scope.position?.start.offset ?? 0;
  const checkCellBoundaries = (until: number) => {
    if (!inTableRow || until <= cursor) return;
    let pos = cursor;
    while (pos < until) {
      if (source[pos] === "|" && !isEscaped(source, pos) && !atomicContains?.(pos)) {
        const runEnd = pipeRunEnd(pos + 1);
        handlePipeRun(pos, runEnd - pos);
        pos = runEnd;
      } else {
        pos += 1;
      }
    }
    cursor = Math.max(cursor, pos);
  };

  const collect = (node: MarkdownNode) => {
    const { position } = node;
    const offset = position?.start.offset;
    const nodeEnd = position?.end.offset;
    if (offset === undefined || nodeEnd === undefined) return;
    checkCellBoundaries(offset);
    if (
      node !== scope &&
      (node.type === "linkReference" ||
        node.type === "image" ||
        node.type === "imageReference" ||
        (node.type === "link" && (source[offset] === "[" || source[offset] === "<")))
    ) {
      cursor = Math.max(cursor, nodeEnd);
      return;
    }
    if (node.type === "html" || (node.type === "inlineCode" && !atomicContains)) {
      cursor = Math.max(cursor, nodeEnd);
      return;
    }
    if (node.type === "text" || node.type === "inlineCode") {
      const scanStart = Math.max(offset, cursor);
      cursor = Math.max(cursor, nodeEnd);
      if (scanStart >= nodeEnd) return;
      const raw = source.slice(scanStart, nodeEnd);
      for (const match of raw.matchAll(/\\[\\$|]|\$+|\|+/g)) {
        const value = match[0];
        if (value === "\\\\" || value === "\\$" || value === "\\|") continue;
        const start = scanStart + match.index;
        if (atomicContains?.(start)) continue;
        if (value[0] === "|") {
          const runEnd = inTableRow ? pipeRunEnd(start + value.length) : start + value.length;
          if (inTableRow) cursor = Math.max(cursor, runEnd);
          handlePipeRun(start, runEnd - start);
          continue;
        }
        if (!latexMath || value.length > 2) continue;
        const end = start + value.length;
        // md4c cannot close a formula before a word or digit, as in a second price.
        const after = source.codePointAt(end);
        const canClose = after === undefined || boundary.test(String.fromCodePoint(after));
        if (canClose && openers.length > 0 && openers.at(-1)!.value === value) {
          const opener = openers.at(-1)!;
          dollarRanges.push({ start: opener.start, end });
          popAfter(opener.start);
          openers.length = 0;
          continue;
        }
        const before = Array.from(source.slice(Math.max(0, start - 2), start)).at(-1);
        if (before === undefined || boundary.test(before)) {
          openers.push({ start, value });
        }
      }
      return;
    }
    if (!("children" in node)) return;
    const isResolvedSpan =
      node !== scope &&
      (node.type === "emphasis" || node.type === "strong" || node.type === "delete");
    if (isResolvedSpan) resolvedSpanOpeners.push({ node, start: offset });
    node.children.forEach(collect);
    if (node === scope) checkCellBoundaries(scopeEnd);
    if (isResolvedSpan && resolvedSpanOpeners.at(-1)?.node === node) {
      resolvedSpanOpeners.pop();
      popAfter(offset);
    }
  };
  collect(scope);

  const dollarMathContains = dollarRanges.length > 0 ? rangesContain(dollarRanges) : undefined;
  let spoilers: NativeSpoilerBounds | undefined;
  if (spoilerPairs.length > 0) {
    const openerEnds = new Set<number>();
    const closerStarts = new Set<number>();
    for (const pair of spoilerPairs) {
      if (dollarMathContains?.(pair.openerStart)) continue;
      openerEnds.add(pair.openerStart + 2);
      closerStarts.add(pair.closerStart);
    }
    if (openerEnds.size > 0) spoilers = { openerEnds, closerStarts };
  }
  return {
    dollarMathContains,
    spoilers,
    invalidatedSpans: invalidatedSpans.size > 0 ? invalidatedSpans : undefined,
  };
}

const PERMISSIVE_URL_START = /(?:https?|ftp):\/\/|www\./g;
const SCHEME_AFTER_CHARS = ")}].!?,;:*_~'\"`<>";
const WWW_AFTER_CHARS = ")}].!?,;";
const SCHEME_TRAILING_PUNCT = "?!.,:;*";

/** Match one permissive autolink segment following md4c's `md_analyze_permissive_autolink_segment`. */
function scanPermissiveSegment(
  text: string,
  start: number,
  end: number,
  componentDelim: string,
  wordExtra: string,
  wordDelims: string,
): { end: number; components: number } | null {
  let off = start;
  let components = 0;
  let openParens = 0;
  let seenWordDelim = true;
  let seenComponentDelim = true;
  let componentBeg = start;

  while (off < end) {
    const ch = text[off]!;
    if (ch === "(") {
      openParens += 1;
    } else if (ch === ")") {
      if (openParens <= 0) break;
      openParens -= 1;
    }

    if (/[a-zA-Z0-9]/.test(ch) || wordExtra.includes(ch)) {
      seenWordDelim = false;
      seenComponentDelim = false;
    } else {
      if (seenWordDelim) break;
      if (wordDelims.includes(ch)) {
        seenWordDelim = true;
      } else if (componentDelim && ch === componentDelim) {
        if (seenComponentDelim) break;
        seenComponentDelim = true;
        componentBeg = off;
        components += 1;
      } else {
        break;
      }
    }
    off += 1;
  }

  if (seenWordDelim || seenComponentDelim) off -= 1;
  if (off !== componentBeg) components += 1;
  if (openParens !== 0) return null;
  return { end: off, components };
}

function isBlockquotePrefix(source: string, index: number): boolean {
  let lineStart = index;
  while (lineStart > 0 && source[lineStart - 1] !== "\n" && source[lineStart - 1] !== "\r") {
    lineStart -= 1;
  }
  return /^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+|>[ \t]?)*>$/.test(source.slice(lineStart, index));
}

function findBracketLabelEnd(source: string, openBracket: number, limit: number): number {
  const missingBackticks = new Set<number>();
  let depth = 1;
  let pos = openBracket + 1;
  while (pos < limit) {
    const ch = source[pos]!;
    if (ch === "\\" && pos + 1 < limit) {
      pos += 2;
      continue;
    }
    if (ch === "`") {
      const { ticks, close } = scanCodeSpanEnd(source, pos, limit, missingBackticks);
      pos = close !== -1 ? close : pos + ticks;
      continue;
    }
    if (ch === "<") {
      const autolinkEnd = matchAngleAutolinkEnd(source, pos, limit);
      if (autolinkEnd !== -1) {
        pos = autolinkEnd;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return pos;
    }
    pos += 1;
  }
  return -1;
}

function isTableCellPipe(source: string, pipeOffset: number): boolean {
  let runStart = pipeOffset;
  while (runStart > 0 && source[runStart - 1] === "|") runStart -= 1;
  if (isEscaped(source, runStart)) {
    if (pipeOffset === runStart) return false;
    runStart += 1;
  }
  let runEnd = pipeOffset + 1;
  while (runEnd < source.length && source[runEnd] === "|") runEnd += 1;
  // Length-2 `||` is reserved for spoilers in md4c, not a table cell boundary.
  return runEnd - runStart !== 2;
}

interface NativeInlineContext {
  readonly insideLink: boolean;
  readonly atInlineStart?: boolean;
  readonly atInlineEnd?: boolean;
  readonly inBlockquote?: boolean;
  readonly inTableCell?: boolean;
  readonly spoilers?: NativeSpoilerBounds;
  readonly invalidatedSpans?: ReadonlySet<MarkdownNode>;
  readonly atomicContains?: (offset: number) => boolean;
  readonly skip?: (offset: number) => boolean;
}

interface NativeUrl extends OffsetRange {
  readonly scheme: boolean;
  readonly url: string;
}

function permissiveUrlAutolinks(
  source: string,
  nodeStart: number,
  nodeEnd: number,
  { atInlineStart, atInlineEnd, inBlockquote, inTableCell, spoilers }: NativeInlineContext,
): NativeUrl[] {
  const raw = source.slice(nodeStart, nodeEnd);
  if (!raw.includes("://") && !raw.includes("www.")) return [];
  const urls: NativeUrl[] = [];
  let minStart = nodeStart;
  for (const match of raw.matchAll(PERMISSIVE_URL_START)) {
    const beg = nodeStart + match.index;
    if (beg < minStart) continue;
    const scheme = match[0] !== "www.";
    const prev = beg > 0 ? source[beg - 1] : undefined;
    const afterBlockquoteMarker = inBlockquote && prev === ">" && isBlockquotePrefix(source, beg);
    const afterTablePipe =
      inTableCell && beg === nodeStart && prev === "|" && isTableCellPipe(source, beg - 1);
    const afterSpoilerOpener = spoilers?.openerEnds.has(beg) ?? false;
    const validBefore =
      prev === undefined ||
      /[\s({[]/u.test(prev) ||
      (beg === nodeStart && atInlineStart) ||
      afterBlockquoteMarker ||
      afterTablePipe ||
      afterSpoilerOpener;
    if (!validBefore) continue;

    const host = scanPermissiveSegment(source, beg + match[0].length, nodeEnd, ".", "", "-_");
    if (!host || host.components < (scheme ? 1 : 2)) continue;
    let end = host.end;

    if (scheme && end + 1 < nodeEnd && source[end] === ":" && /\d/.test(source[end + 1]!)) {
      end += 1;
      while (end < nodeEnd && /\d/.test(source[end]!)) end += 1;
    }

    if (end < nodeEnd && source[end] === "/") {
      const path = scanPermissiveSegment(
        source,
        end + 1,
        nodeEnd,
        "/",
        scheme ? ".+-_~%:()@&!,;" : ".+-_~%",
        "",
      );
      if (!path) continue;
      end = path.end;
      if (end < nodeEnd && source[end] === "/") end += 1;
    }

    if (end < nodeEnd && source[end] === "?") {
      const query = scanPermissiveSegment(
        source,
        end + 1,
        nodeEnd,
        "&",
        scheme ? "._=():!~%,;@+-" : "._=()",
        scheme ? "" : "+-",
      );
      if (!query) continue;
      end = query.end;
    }

    if (end < nodeEnd && source[end] === "#") {
      const fragment = scanPermissiveSegment(
        source,
        end + 1,
        nodeEnd,
        "",
        scheme ? ".-+_:%~/!?=&@,;" : "",
        scheme ? "" : ".-+_",
      );
      if (!fragment) continue;
      end = fragment.end;
    }

    if (scheme) {
      while (end > beg + match[0].length && SCHEME_TRAILING_PUNCT.includes(source[end - 1]!)) {
        end -= 1;
      }
    }

    const next = end < source.length ? source[end] : undefined;
    const afterAllowed = scheme ? SCHEME_AFTER_CHARS : WWW_AFTER_CHARS;
    const beforeTablePipe =
      inTableCell && end === nodeEnd && next === "|" && isTableCellPipe(source, end);
    const beforeSpoilerCloser = spoilers?.closerStarts.has(end) ?? false;
    const validAfter =
      next === undefined ||
      /\s/u.test(next) ||
      afterAllowed.includes(next) ||
      (end === nodeEnd && atInlineEnd) ||
      beforeTablePipe ||
      beforeSpoilerCloser;
    if (!validAfter) continue;

    urls.push({ start: beg, end, scheme, url: source.slice(beg, end) });
    minStart = end;
  }
  return urls;
}

function hasMultipleTildes(text: string): boolean {
  const first = text.indexOf("~");
  return first !== -1 && text.indexOf("~", first + 1) !== -1;
}

function rewriteLiteralTildes(
  markdown: string,
  latexMath: boolean,
  tildeParser: typeof literalTildeParser,
  initialInsideLink: boolean,
): string {
  if (!hasMultipleTildes(markdown)) return markdown;
  // Image labels are parsed again as standalone text. Keep any leading BOMs out of
  // both the parser offsets and the edits, then put them back verbatim.
  const bom = /^\uFEFF+/.exec(markdown)?.[0] ?? "";
  const source = markdown.slice(bom.length);
  const edits: MarkdownEdit[] = [];
  const escapeProseRange = (
    rangeStart: number,
    rangeEnd: number,
    skip?: (offset: number) => boolean,
  ) => {
    for (const match of source.slice(rangeStart, rangeEnd).matchAll(/~+/g)) {
      const start = rangeStart + match.index;
      const escaped = isEscaped(source, start) ? 1 : 0;
      if (match[0].length - escaped !== 1) continue;
      const offset = start + escaped;
      if (skip?.(offset)) continue;
      // Numeric entity avoids backslash escapes, which `preserveWindowsPaths` renders literally.
      edits.push({ start: offset, end: offset + 1, content: "&#126;" });
    }
  };
  const visit = (node: MarkdownNode, context: NativeInlineContext) => {
    const { insideLink, atInlineStart, atInlineEnd } = context;
    let { skip, atomicContains, spoilers, invalidatedSpans } = context;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    // Angle autolinks render their URI literally without strikethrough or entity decoding.
    if (node.type === "link" && source[start] === "<") return;
    if (node.type === "image" || node.type === "imageReference") {
      if (skip?.(start) || source[start] !== "!" || source[start + 1] !== "[") return;
      const labelStart = start + 2;
      const labelEnd =
        node.type === "imageReference" && node.referenceType !== "full"
          ? end - (node.referenceType === "collapsed" ? 3 : 1)
          : findBracketLabelEnd(source, start + 1, end);
      if (labelEnd <= labelStart) return;
      const altSource = source.slice(labelStart, labelEnd);
      if (!altSource.includes("~")) return;
      const altRewritten = rewriteLiteralTildes(
        altSource,
        latexMath,
        inlineLiteralTildeParser,
        insideLink,
      );
      if (altRewritten === altSource) return;
      if (node.type === "imageReference" && node.referenceType !== "full") {
        // Promote shortcut/collapsed image references to full so the reference lookup stays intact.
        edits.push({ start: labelStart, end, content: `${altRewritten}][${altSource}]` });
      } else {
        edits.push({ start: labelStart, end: labelEnd, content: altRewritten });
      }
      return;
    }
    // A bracket formula can consume one of remark's code delimiters, leaving prose behind.
    if (node.type === "text" || (atomicContains && node.type === "inlineCode")) {
      if (!source.slice(start, end).includes("~")) return;
      const urls = insideLink ? [] : permissiveUrlAutolinks(source, start, end, context);
      let cursor = start;
      for (const link of urls) {
        if (link.start > cursor) escapeProseRange(cursor, link.start, skip);
        // Protect URLs containing `~` (strike truncates autolink) or directly followed by `~`
        // (`&#126;` starts with `&`, which is not a valid md4c trailing autolink boundary).
        const followedBySingleTilde = source[link.end] === "~" && source[link.end + 1] !== "~";
        if ((link.url.includes("~") || followedBySingleTilde) && !skip?.(link.start)) {
          if (link.scheme && !/[&<>\s\\]/.test(link.url)) {
            edits.push({ start: link.start, end: link.end, content: `<${link.url}>` });
          } else {
            const href = link.scheme ? link.url : `http://${link.url}`;
            // Encode label markup and autolink triggers as entities so `preserveWindowsPaths`
            // never exposes stray backslashes and md4c never nests inner autolinks.
            const text = link.url
              .replace(/[\\[\]`*_~|&<>$:@!]/g, (ch) => `&#${ch.charCodeAt(0)};`)
              .replace(/www\./g, "www&#46;");
            edits.push({
              start: link.start,
              end: link.end,
              content: `[${text}](${markdownDestination(href)})`,
            });
          }
        }
        cursor = link.end;
      }
      if (cursor < end) escapeProseRange(cursor, end, skip);
      return;
    }
    if (!("children" in node)) return;
    const isBlock =
      node.type === "paragraph" || node.type === "heading" || node.type === "tableRow";
    const isLinkScope = node.type === "link" || node.type === "linkReference";
    if (isBlock || isLinkScope) {
      const slice = source.slice(start, end);
      // A streamed block is prepared on its own. Delimiters cannot pair across blocks.
      if (isBlock ? !hasMultipleTildes(slice) : !slice.includes("~")) return;
      if (
        isBlock &&
        (slice.includes(LONG_BACKTICKS) ||
          (node.type === "tableRow" && (slice.includes("`") || slice.includes("<"))) ||
          (latexMath && (slice.includes("\\(") || slice.includes("\\["))))
      ) {
        atomicContains = rangesContain(nativeAtomicSpans(source, start, end, latexMath));
        skip = atomicContains;
      }
      const spans =
        (latexMath && slice.includes("$")) || slice.includes("||")
          ? analyzeNativeInlineSpans(source, node, latexMath, atomicContains)
          : undefined;
      spoilers = spans?.spoilers;
      invalidatedSpans = spans?.invalidatedSpans;
      const insideMath = spans?.dollarMathContains;
      if (insideMath) {
        const outside = skip;
        skip = (offset) => outside?.(offset) || insideMath(offset);
      }
    }
    const isInlineContainer =
      (node.type === "emphasis" || node.type === "strong" || node.type === "delete") &&
      !invalidatedSpans?.has(node);
    const before = edits.length;
    const lastIndex = node.children.length - 1;
    node.children.forEach((child, index) =>
      visit(child, {
        insideLink: insideLink || isLinkScope,
        atInlineStart: (isInlineContainer || atInlineStart) && index === 0,
        atInlineEnd: (isInlineContainer || atInlineEnd) && index === lastIndex,
        inBlockquote: context.inBlockquote || node.type === "blockquote",
        inTableCell: context.inTableCell || node.type === "tableCell",
        atomicContains,
        skip,
        spoilers,
        invalidatedSpans,
      }),
    );
    if (node.type === "linkReference" && node.referenceType !== "full" && edits.length > before) {
      // A shortcut or collapsed reference uses the original label to look up its definition.
      const labelEnd = end - (node.referenceType === "collapsed" ? 3 : 1);
      edits.push({
        start: labelEnd + 1,
        end,
        content: `[${source.slice(start + 1, labelEnd)}]`,
      });
    }
  };
  const root =
    tildeParser === literalTildeParser && !/(?:@|:\/\/|www\.)/i.test(source)
      ? parse(source)
      : tildeParser.parse(source);
  visit(root, { insideLink: initialInsideLink });
  return bom + applyMarkdownEdits(source, edits);
}

/** md4c accepts single-tilde strikethrough. Escape prose after the other native rewrites. */
export function markdownWithLiteralTildes(markdown: string, latexMath: boolean): string {
  return rewriteLiteralTildes(markdown, latexMath, literalTildeParser, false);
}
