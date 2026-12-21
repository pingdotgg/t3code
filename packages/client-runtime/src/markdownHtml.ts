import type { Root, RootContent } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);
export type MarkdownNode = Root | RootContent;

// A message usually reaches native unchanged by the HTML pass, so the file link pass after it
// would parse the same text again (~20 ms for a long reply on Android). These passes only read
// the tree; parseMarkdownDocument hands its tree out, so it parses its own.
let lastParse: { readonly markdown: string; readonly root: Root } | null = null;
/** The tree of the last document parsed, shared by every pass that only reads it. */
export function parseMarkdownReadOnly(markdown: string): Root {
  if (lastParse?.markdown !== markdown) lastParse = { markdown, root: parser.parse(markdown) };
  return lastParse.root;
}

export function isLastParsedMarkdown(markdown: string): boolean {
  return lastParse?.markdown === markdown;
}

/** A tree the caller may change. */
export function parseMarkdown(markdown: string): Root {
  return parser.parse(markdown);
}

export interface MarkdownEdit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

/** remark-parse omits one initial BOM from its source offsets, so they index the text after it. */
export function splitLeadingBom(markdown: string): readonly [bom: string, source: string] {
  return markdown.startsWith("\uFEFF") ? ["\uFEFF", markdown.slice(1)] : ["", markdown];
}

export function applyMarkdownEdits(markdown: string, edits: MarkdownEdit[]): string {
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
  let ruby: { readings: number[]; fallback: boolean; reading?: number | undefined } | undefined;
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

const SCRIPT_TAG = /^<(\/?)(su[bp])[\s/>]/i;
const SCRIPT_CHARACTERS = {
  sup: "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾",
  sub: "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎",
} as const;
const SCRIPT_SOURCE = "0123456789+-=()";
type ScriptName = keyof typeof SCRIPT_CHARACTERS;

/** What closes each open `<sup>`/`<sub>`, and the script its text is being written in. */
type ScriptState = { readonly closers: string[]; convert?: ScriptName | undefined };

function scriptText(text: string, name: ScriptName): string {
  return text.replace(
    /[\s\S]/g,
    (char) => SCRIPT_CHARACTERS[name][SCRIPT_SOURCE.indexOf(char)] ?? char,
  );
}

/**
 * Native Markdown has no superscript, and dropping the tags of `10<sup>6</sup>` leaves `106`.
 * A script attached to its base is written in Unicode script characters where they exist and
 * as `^(…)` or `_(…)` otherwise; one that stands alone is small text and keeps only its text.
 * `inner` is the script's text when nothing but text lies between its tags.
 */
function scriptMarkdown(
  tag: RegExpExecArray,
  scripts: ScriptState,
  before: string | undefined,
  inner: string | undefined,
): string {
  if (tag[1]) {
    scripts.convert = undefined;
    return scripts.closers.pop() ?? "";
  }
  const name = tag[2]!.toLowerCase() as ScriptName;
  const attached = inner !== "" && before !== undefined && !/\s/.test(before);
  if (attached && inner && /^[\d+\-=()]+$/.test(inner)) {
    scripts.convert = name;
    scripts.closers.push("");
    return "";
  }
  scripts.closers.push(attached ? ")" : "");
  return attached ? (name === "sup" ? "^(" : "\\_(") : "";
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
    readonly anchors?: AnchorState | undefined;
    readonly ruby?: TagReplacements | undefined;
    readonly scripts?: ScriptState | undefined;
    /** The output character before `content`, and the text up to the next tag after it. */
    readonly before?: string | undefined;
    readonly scriptInner?: string | undefined;
    /** Where the source continues after `content`. */
    readonly following?: { text: string; index: number } | undefined;
    readonly inTableCell?: boolean | undefined;
    /** `markdownHtmlTags(content)`, when the caller already has it. */
    readonly tags?: readonly RegExpExecArray[] | undefined;
  } = {},
): string {
  const tags = options.tags ?? markdownHtmlTags(content);
  const anchors =
    options.anchors ??
    anchorMarkdown(tags.map((tag) => tag[0]).filter((tag) => ANCHOR_TAG.test(tag)));
  const ruby =
    options.ruby ?? rubyMarkdown(tags.map((tag) => tag[0]).filter((tag) => RUBY_TAG.test(tag)));
  const scripts = options.scripts ?? { closers: [] };
  // Kept as non-empty parts: reading the end of a `+=`-built string makes V8 copy all of it.
  const result: string[] = [];
  const append = (part: string) => {
    if (part) result.push(part);
  };
  let end = 0;
  for (const [index, match] of tags.entries()) {
    const between = content.slice(end, match.index);
    const text = scripts.convert ? scriptText(between, scripts.convert) : between;
    append(anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
    const script = SCRIPT_TAG.exec(match[0]);
    const next = tags[index + 1];
    let replacement = script
      ? scriptMarkdown(
          script,
          scripts,
          result.at(-1)?.at(-1) ?? options.before,
          next
            ? SCRIPT_TAG.exec(next[0])?.[1]
              ? content.slice(match.index + match[0].length, next.index)
              : undefined
            : options.scriptInner,
        )
      : htmlTagMarkdown(match[0], anchors, ruby, options);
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
  const rest = content.slice(end);
  const text = scripts.convert ? scriptText(rest, scripts.convert) : rest;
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
  options: { readonly inTableCell?: boolean | undefined },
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
  // Dropping these would show retracted text as current.
  if (/^<\/?(?:del|s|strike)[\s/>]/i.test(tag)) return "~~";
  return "";
}

const MAY_HOLD_HTML = /<(?:!--|\/?[a-z])/i;

/** Whether `markdownWithHtml` has raw HTML to rewrite: a tag or comment outside code. */
export function markdownHasHtml(markdown: string): boolean {
  if (!MAY_HOLD_HTML.test(markdown)) return false;
  const holdsHtml = (node: MarkdownNode): boolean =>
    node.type === "html" || ("children" in node && node.children.some(holdsHtml));
  return holdsHtml(parseMarkdownReadOnly(markdown));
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
    const scripts: ScriptState | undefined = phrasing ? { closers: [] } : undefined;
    let before: string | undefined;
    for (const [index, child] of children.entries()) {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      const linkLabel = inLink || (anchors?.open ?? 0) > 0;
      if (child.type === "text") {
        if (start === undefined || end === undefined) continue;
        const authored = source.slice(start, end);
        // The parsed value: a character reference in the source would be converted in pieces.
        const text = scripts?.convert ? scriptText(child.value, scripts.convert) : authored;
        const escaped = linkLabel ? escapeLinkLabel(text) : text;
        const content = anchors?.open ? labelOutput(escaped, anchors) : escaped;
        if (content !== authored) edits.push({ start, end, content });
        before = content.at(-1) ?? before;
        continue;
      }
      if (child.type !== "html") {
        if (anchors) anchors.lineEnd = child.type === "break";
        visit(child, inTableCell, linkLabel);
        before = end === undefined ? before : source[end - 1];
        continue;
      }
      const inner = children[index + 1];
      const closing = children[index + 2];
      const following = end === undefined ? undefined : { text: source, index: end };
      const content = markdownHtmlContent(child.value, {
        anchors,
        ruby,
        scripts,
        // A block of HTML starts its own line, so nothing before it is a script's base.
        before: phrasing ? before : undefined,
        scriptInner:
          inner?.type === "text" && closing?.type === "html" && SCRIPT_TAG.exec(closing.value)?.[1]
            ? inner.value
            : undefined,
        inTableCell,
        following,
        tags: childTags.get(child),
      });
      before = content.at(-1) ?? before;
      if (start === undefined || end === undefined) continue;
      // Text before an outermost link is never edited, so this edit cannot overlap another.
      if (content.startsWith("[") && !linkLabel && bangBefore(source, start))
        edits.push({ start: start - 1, end: start, content: "\\!" });
      edits.push({ start, end, content });
    }
  };
  visit(parseMarkdownReadOnly(markdown), false, false);
  return applyMarkdownEdits(markdown, edits);
}

/**
 * `markdown` without its HTML comments outside code, which no renderer shows. Bots lead and
 * trail their comments with them, so what a reader sees is decided on this text.
 */
export function markdownWithoutHtmlComments(markdown: string): string {
  if (!markdown.includes("<!--")) return markdown;
  const edits: MarkdownEdit[] = [];
  const visit = (node: MarkdownNode) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === "html" && start !== undefined && end !== undefined) {
      const comments = markdownHtmlTags(node.value).filter((tag) => tag[0].startsWith("<!--"));
      if (comments.length === 0) return;
      const parts: string[] = [];
      let offset = 0;
      for (const comment of comments) {
        parts.push(node.value.slice(offset, comment.index));
        offset = comment.index + comment[0].length;
      }
      edits.push({ start, end, content: parts.join("") + node.value.slice(offset) });
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parseMarkdownReadOnly(markdown));
  return applyMarkdownEdits(markdown, edits);
}
