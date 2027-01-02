import { expandIndentedCodeTabs } from "@t3tools/shared/markdownListIndentation";
import { codexDirectivesHtml } from "./codexDirectives.ts";
import { utf16Offsets } from "./wordsSource.ts";

/**
 * Words' HTML for some Markdown with `data-sourcepos`; `indent` is its first line's column, and
 * `recover` recovers its own wide-indented items too.
 */
export type RenderPositioned = (markdown: string, indent: number, recover: boolean) => string;

const INLINE_PREFIX = "t3-markdown-inline-prefix ";
const SOURCEPOS = "data-sourcepos";

/** Words drew a list item that opens with a code block, which `recoverIndentedListItems` reads. */
export const mayHaveIndentedListItem = (html: string) => /<li\b[^>]*>\s*<pre\b/.test(html);

const positionOf = (element: Element) => {
  const match = /^(\d+)-(\d+)$/.exec(element.getAttribute(SOURCEPOS) ?? "");
  return match ? { start: Number(match[1]), end: Number(match[2]) } : null;
};

/** UTF-8 byte offsets for UTF-16 offsets into `source`, the inverse of `utf16Offsets`. */
function byteOffsets(source: string): (index: number) => number {
  if (!/[^\x00-\x7f]/.test(source)) return (index) => index;
  const bytes = new Uint32Array(source.length + 1);
  for (let index = 0; index < source.length; index++) {
    const code = source.charCodeAt(index);
    // A surrogate pair is four bytes, two per half.
    bytes[index + 1] =
      bytes[index]! +
      (code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code < 0xe000 ? 2 : 3);
  }
  return (index) => bytes[Math.max(0, Math.min(index, source.length))]!;
}

const LINE_ENDING = /\r\n|\r|\n/;

/**
 * apps/web wordsHast's `markdownReferenceDefinitions`: each label `markdown` could define, as
 * the definition Words reads for it, so text parsed again on its own keeps its reference links.
 */
function referenceDefinitions(markdown: string, render: RenderPositioned): string[] {
  const labels = new Map<string, string>();
  for (const match of markdown.matchAll(/\[((?:[^\\[\]]|\\.){1,999})\]:/g)) {
    // A label wrapped inside a blockquote continues after `>` prefixes, which may also be text.
    for (const raw of [match[1]!, match[1]!.replace(/(\r\n?|\n)(?:[ \t]*>)+/g, "$1")]) {
      const label = raw.replace(/[ \t\r\n\f\v]+/g, " ");
      const key = label.replace(/^ | $/g, "").toLowerCase();
      if (key !== "" && !labels.has(key)) labels.set(key, label);
    }
  }
  if (labels.size === 0) return [];
  let probe = "";
  const lookups = new Map<number, string>();
  for (const label of labels.values()) {
    lookups.set(probe.length, label);
    probe += `[${label}]\n\n`;
  }
  const labelsEnd = probe.length;
  probe += markdown.replace(/^\uFEFF/, "");
  const offsetOf = utf16Offsets(probe);
  const template = document.createElement("template");
  template.innerHTML = render(probe, 0, false);
  const definitions: string[] = [];
  for (const anchor of template.content.querySelectorAll(`a[${SOURCEPOS}]`)) {
    const position = positionOf(anchor);
    const start = position === null ? -1 : offsetOf(position.start);
    const label = start < labelsEnd ? lookups.get(start) : undefined;
    if (label === undefined || anchor.hasAttribute("data-footnote-ref")) continue;
    const href = (anchor.getAttribute("href") ?? "")
      .replace(/&/g, "&amp;")
      .replace(/[<>\\\n]/g, encodeURIComponent);
    const title = anchor.getAttribute("title");
    definitions.push(
      `[${label}]: <${href}>${title === null ? "" : ` "${title.replace(/\s+/g, " ").replace(/["\\]/g, "\\$&").replace(/&/g, "&amp;")}"`}`,
    );
  }
  return definitions;
}

/** remark-rehype's listLoose: a blank line between items, or an item Words wrote as paragraphs. */
function isLooseList(list: Element, source: string, offsetOf: (byte: number) => number): boolean {
  const items = [...list.children].filter((child) => child.tagName === "LI");
  return items.some((item, index) => {
    if ([...item.children].some((child) => child.tagName === "P")) return true;
    if (index === 0) return false;
    const previous = positionOf(items[index - 1]!);
    const current = positionOf(item);
    if (previous === null || current === null) return false;
    return /(?:\r\n|\r(?!\n)|\n)[ \t>]*[\r\n]/.test(
      source.slice(offsetOf(previous.end), offsetOf(current.start)),
    );
  });
}

/**
 * apps/web resets a list's looseness at an item holding a block directive, which can become a
 * paragraph: items up to `item` with one that does make the list loose for `item`.
 */
function directiveParagraphBefore(
  list: Element,
  item: Element,
  source: string,
  offsetOf: (byte: number) => number,
): boolean {
  for (const candidate of list.children) {
    if (candidate.tagName !== "LI") continue;
    for (const child of candidate.children) {
      if (child.tagName === "DIV" && child.hasAttribute("data-directive")) {
        if (codexDirectivesHtml(child.outerHTML, source, offsetOf).startsWith("<p>")) return true;
      }
    }
    if (candidate === item) return false;
  }
  return false;
}

const isBlank = (node: Node | null | undefined) =>
  node?.nodeType === Node.TEXT_NODE && (node.nodeValue ?? "").trim() === "";

/**
 * apps/web wordsHast's `recoverIndentedCode` (remarkNormalizeListItemIndentation): four spaces
 * after a list marker make indented code, but agents mean wide indentation, so code starting on
 * the marker's line is Markdown again. `html` is Words' HTML for `source` with positions. A
 * recovered item keeps only its formulas' positions, moved to where they sit in `source`.
 */
export function recoverIndentedListItems(
  html: string,
  source: string,
  render: RenderPositioned,
): string {
  if (!mayHaveIndentedListItem(html)) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  const offsetOf = utf16Offsets(source);
  let bytesOf: ((index: number) => number) | undefined;
  let documentDefinitions: string[] | undefined;
  const loose = new Map<Element, boolean>();
  let changed = false;

  for (const item of template.content.querySelectorAll("li")) {
    const code = item.firstElementChild;
    const itemPosition = positionOf(item);
    const codePosition = code === null ? null : positionOf(code);
    if (code?.tagName !== "PRE" || itemPosition === null || codePosition === null) continue;
    const itemStart = offsetOf(itemPosition.start);
    const codeStart = offsetOf(codePosition.start);
    const codeEnd = offsetOf(codePosition.end);
    const written = code.textContent ?? "";
    if (!/^[\t ]/.test(written)) continue;
    if (/[\r\n]/.test(source.slice(itemStart, codeStart)) || /[`~]/.test(source[codeStart] ?? "")) {
      continue;
    }
    const value = expandIndentedCodeTabs(written, source, itemStart);
    // The trimmed first line sets where the item's content starts.
    const indent = [.../^[\t ]*/.exec(value)![0]].reduce(
      (column, character) => (character === "\t" ? (Math.floor(column / 4) + 1) * 4 : column + 1),
      0,
    );
    const text = value.trim();
    const definitions = [
      ...referenceDefinitions(text, render),
      ...(documentDefinitions ??= referenceDefinitions(source, render)),
    ]
      .map((definition) => `${definition}\n\n`)
      .join("");
    // The prefix keeps block syntax at the start, such as `#`, from opening a block.
    const recoveredSource = `${definitions}${INLINE_PREFIX}${text}`;
    const recovered = document.createElement("template");
    recovered.innerHTML = render(recoveredSource, indent, true);
    const block = recovered.content.firstElementChild;
    if (block === null || !/^(?:P|H[1-6])$/.test(block.tagName)) continue;
    const first = block.firstChild;
    if (first?.nodeType !== Node.TEXT_NODE || !first.nodeValue!.startsWith(INLINE_PREFIX)) {
      continue;
    }
    first.nodeValue = first.nodeValue!.slice(INLINE_PREFIX.length);
    if (first.nodeValue === "") first.remove();

    // Each code line is its source line's end, behind indentation Words removed or tabs expanded.
    const sourceLines: Array<{ start: number; end: number }> = [];
    const parts = source.slice(codeStart, codeEnd).split(/(\r\n|\r|\n)/);
    for (let index = 0, at = codeStart; index < parts.length; index += 2) {
      const line = parts[index]!;
      sourceLines.push({ start: at, end: at + line.length });
      at += line.length + (parts[index + 1]?.length ?? 0);
    }
    const valueLines = value.split(LINE_ENDING);
    const lead = value.length - value.trimStart().length;
    const prefixLength = recoveredSource.length - text.length;
    const recoveredOffset = utf16Offsets(recoveredSource);
    const toSource = (byte: number) => {
      let at = recoveredOffset(byte) - prefixLength + lead;
      if (at < lead) return null;
      for (const [index, line] of valueLines.entries()) {
        const sourceLine = sourceLines[index];
        if (sourceLine === undefined) return null;
        if (at <= line.length) {
          return Math.max(sourceLine.start, sourceLine.end - (line.length - at));
        }
        at -= line.length + 1;
      }
      return null;
    };
    bytesOf ??= byteOffsets(source);
    for (const element of recovered.content.querySelectorAll(`[${SOURCEPOS}]`)) {
      const position = element.tagName.toLowerCase() === "svg" ? positionOf(element) : null;
      const start = position === null ? null : toSource(position.start);
      const end = position === null ? null : toSource(position.end);
      if (start === null || end === null) element.removeAttribute(SOURCEPOS);
      else element.setAttribute(SOURCEPOS, `${bytesOf(start)}-${bytesOf(end)}`);
    }

    const list = item.parentElement;
    let isLoose = list === null ? false : loose.get(list);
    if (isLoose === undefined && list !== null) {
      isLoose = isLooseList(list, source, offsetOf);
      loose.set(list, isLoose);
    }
    if (isLoose === false && list !== null) {
      isLoose = directiveParagraphBefore(list, item, source, offsetOf);
    }
    let blocks = [...recovered.content.childNodes].filter((node) => !isBlank(node));
    if (!isLoose) {
      // A tight item shows its text bare, as remark-rehype unwraps its paragraphs.
      blocks = blocks.flatMap((node, index) => [
        ...(index > 0 ? [document.createTextNode("\n")] : []),
        ...(node instanceof Element && node.tagName === "P" ? [...node.childNodes] : [node]),
      ]);
      if (block.tagName === "P") {
        if (isBlank(code.previousSibling)) code.previousSibling!.remove();
        if (isBlank(code.nextSibling) && code.nextSibling === item.lastChild) {
          code.nextSibling!.remove();
        }
      }
    }
    code.replaceWith(...blocks);
    changed = true;
  }
  return changed ? template.innerHTML : html;
}
