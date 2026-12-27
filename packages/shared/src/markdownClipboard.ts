import { scriptNumber } from "./scriptNumber.ts";
import { UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import { parseUrl } from "./url.ts";

const SKIPPED_TAGS = new Set(["BUTTON", "SCRIPT", "STYLE", "TEMPLATE"]);
const SKIPPED_CLASS_NAMES = ["select-none", "sr-only"];
export const MARKDOWN_CHROME_SELECTOR = SKIPPED_CLASS_NAMES.map(
  (className) => `.${className}`,
).join(", ");
const SANITIZED_HTML_SELECTOR = [
  "button",
  "input",
  "script",
  "style",
  "svg",
  '[aria-hidden="true"]',
  "[data-footnote-backref]",
  MARKDOWN_CHROME_SELECTOR,
].join(", ");

const FENCED_ATTRIBUTE = "data-markdown-fenced";
const ALERT_ATTRIBUTE = "data-markdown-alert";
const ALERT_LABEL = "data-markdown-alert-label";
const LIST_ITEM_CHECKBOX = ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]';
const footnoteLabel = (target: string | null | undefined) =>
  /^#?(?:user-content-)*fn-(.+)$/.exec(target ?? "")?.[1];

export interface MarkdownClipboardPayload {
  text: string;
  html: string;
}

function checkboxMarker(element: Element): string {
  return (element as HTMLInputElement).checked ? "[x]" : "[ ]";
}

function isSkippedElement(element: Element, inTableCell = false): boolean {
  if (element.tagName === "INPUT" && (!inTableCell || element.getAttribute("type") !== "checkbox"))
    return true;
  if (SKIPPED_TAGS.has(element.tagName) || element.localName === "svg") return true;
  if (element.getAttribute("aria-hidden") === "true") return true;
  return SKIPPED_CLASS_NAMES.some((className) => element.classList.contains(className));
}

function wrapInlineSegment(content: string, marker: string): string {
  // A break at either edge belongs outside the delimiters, just like whitespace.
  const leading = /^(?:\s|<br>)*/.exec(content)![0];
  let end = content.trimEnd().length;
  while (end > leading.length && content.endsWith("<br>", end)) {
    const before = content.slice(0, end - 4);
    if (before.endsWith("\\") && ODD_BACKSLASH.test(before)) break;
    end = before.trimEnd().length;
  }
  if (end <= leading.length) return content;
  return `${leading}${marker}${content.slice(leading.length, end)}${marker}${content.slice(end)}`;
}

function wrapInlineMarker(content: string, marker: string): string {
  if (!content.includes("\n")) return wrapInlineSegment(content, marker);
  let out = "";
  let segmentStart = 0;
  // CommonMark treats blank lines as paragraph breaks, so wrap each paragraph outside code.
  for (const match of content.matchAll(/\u0000[\s\S]*?\u0000|\r?\n(?:[ \t]*\r?\n)+/g)) {
    if (match[0].startsWith(CODE_BOUNDARY)) continue;
    const index = match.index;
    out += wrapInlineSegment(content.slice(segmentStart, index), marker) + match[0];
    segmentStart = index + match[0].length;
  }
  return out + wrapInlineSegment(content.slice(segmentStart), marker);
}

// Highlighter spans or newlines identify block code even when its pre wrapper was not copied.
function isBlockCodeElement(element: Element, content: string): boolean {
  if (content.includes("\n")) return true;
  for (const child of element.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE && (child as Element).classList.contains("line")) {
      return true;
    }
  }
  return false;
}

function wrapInlineCode(code: string): string {
  const longestRun = [...(code.match(/`+/g) ?? [])].reduce(
    (max, run) => Math.max(max, run.length),
    0,
  );
  const fence = "`".repeat(Math.max(1, longestRun + (longestRun > 0 ? 1 : 0)));
  // CommonMark strips one edge space from content that has both and isn't all spaces.
  const spaceEdges = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
  const pad = spaceEdges || code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

function codeFenceFor(code: string): string {
  const longestRun = [...(code.match(/`{3,}/g) ?? [])].reduce(
    (max, run) => Math.max(max, run.length),
    0,
  );
  return "`".repeat(Math.max(3, longestRun + 1));
}

export function serializeCodeBlockToMarkdown(source: string, language: string | null): string {
  const code = source.replace(/\n$/, "");
  const fence = codeFenceFor(code);
  return `${fence}${language ?? ""}\n${code}\n${fence}\n\n`;
}

// Brackets copied code so tidyMarkdown leaves its whitespace alone. Code is
// copied as shown, without fences; DOM text from rendered markdown carries no NUL.
const CODE_BOUNDARY = "\u0000";
// An empty code part before a marker the serializer writes keeps escapeBlockStarts off it.
const BLOCK_GUARD = `${CODE_BOUNDARY}${CODE_BOUNDARY}`;
// CommonMark/GFM block starts: headings, quotes, lists, rules, setext, fences, table delimiters.
// Deeper indentation is indented code or a continuation line, where a backslash would show.
const BLOCK_START =
  /\u0000[\s\S]*?\u0000|^( {0,3})(?![ \t])(?:((?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|~{3,})|\d{1,9}(?=[.)](?:[ \t]|$))|(?=#{1,6}(?:[ \t]|$)|>|[-+*](?:[ \t]|$)|=+[ \t]*$|(?:-[ \t]*){2,}$|(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$))/gm;
const escapeBlockStart = (match: string, indent?: string, rule?: string) => {
  if (indent === undefined) return match;
  return rule ? `${indent}${rule.replace(/[*_~]/g, "\\$&")}` : `${match}\\`;
};
const escapeBlockStarts = (text: string) => text.replace(BLOCK_START, escapeBlockStart);
const protectVerbatim = (text: string) =>
  text ? CODE_BOUNDARY + text.replace(/(?<!\n)\n*$/, `${CODE_BOUNDARY}$&`) : "";

function verbatimBlock(code: string): string {
  return `${CODE_BOUNDARY}${code}${CODE_BOUNDARY}\n\n`;
}

// Odd parts are code and keep their markers, so outer passes still skip them.
function outsideCode(markdown: string, tidy: (prose: string) => string): string {
  return markdown
    .split(CODE_BOUNDARY)
    .map((part, index) =>
      index % 2 === 1 ? `${CODE_BOUNDARY}${part}${CODE_BOUNDARY}` : tidy(part),
    )
    .join("");
}

function serializeCodeBlock(pre: Element): string {
  if (pre.hasAttribute(FENCED_ATTRIBUTE) || pre.closest("[data-footnotes]")) {
    const language = pre.closest("[data-language]")?.getAttribute("data-language") ?? null;
    return protectVerbatim(serializeCodeBlockToMarkdown(pre.textContent ?? "", language));
  }
  return verbatimBlock((pre.textContent ?? "").replace(/\n$/, ""));
}

function serializeTableCell(cell: Element): string {
  return serializeChildren(cell, true).replace(/\n+/g, " ").trim();
}

function tableSeparatorFor(headerCells: Array<Element | undefined>): string {
  const markers = headerCells.map((cell) => {
    const align =
      (cell as HTMLElement | undefined)?.style?.textAlign || cell?.getAttribute("align") || "";
    if (align === "left") return ":---";
    if (align === "center") return ":---:";
    if (align === "right") return "---:";
    return "---";
  });
  return `| ${markers.join(" | ")} |`;
}

function serializeTable(table: Element): string {
  // Lay cells onto the rendered grid, so values after a merged cell stay under their headers.
  const rows = tableGrid(table);
  if (rows.length === 0) return "";
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const seen = new Set<Element>();
  const lines = rows.map((row) => {
    const cells = Array.from({ length: columns }, (_, column) => {
      const cell = row[column]?.cell;
      // A merged cell's content goes in its first slot; the slots it also covers stay empty.
      if (!cell || seen.has(cell)) return "";
      seen.add(cell);
      return serializeTableCell(cell);
    });
    return `| ${cells.join(" | ")} |`;
  });
  lines.splice(
    1,
    0,
    tableSeparatorFor(Array.from({ length: columns }, (_, c) => rows[0]![c]?.cell)),
  );
  return `${BLOCK_GUARD}${lines.join(`\n${BLOCK_GUARD}`)}\n\n`;
}

function serializeListItem(
  item: Element,
  ordered: boolean,
  index: number,
  inTableCell: boolean,
): string {
  const checkbox = item.querySelector<HTMLInputElement>(LIST_ITEM_CHECKBOX);
  const task = checkbox ? `${checkboxMarker(checkbox)} ` : "";
  const bullet = ordered ? `${index}. ` : "- ";
  const marker = `${bullet}${task}`;
  let content = outsideCode(serializeChildren(item, inTableCell), (prose) =>
    prose.replace(/\n{3,}/g, "\n\n"),
  ).trim();
  if (!inTableCell) content = escapeBlockStarts(content);
  if (!item.querySelector(":scope > p")) {
    content = outsideCode(content, (prose) => prose.replace(/\n{2,}/g, "\n"));
  }
  // Continuations align after the bullet; task boxes belong to the item text.
  const continuationIndent = " ".repeat(bullet.length);
  const [first = "", ...rest] = content.split("\n");
  return [
    `${BLOCK_GUARD}${marker}${first}`,
    ...rest.map((line) => (line.length > 0 ? `${continuationIndent}${line}` : line)),
  ].join("\n");
}

/** A list number as browsers read it: one that does not fit 32 bits is ignored. */
function listNumber(attribute: string | null): number | null {
  const number = Number.parseInt(attribute ?? "", 10);
  return (number | 0) === number ? number : null;
}

/** A list's items with the numbers an ordered list shows: from `start`, reset by each `value`. */
export function numberedListItems(list: Element): { item: Element; number: number }[] {
  let next = listNumber(list.getAttribute("start")) ?? 1;
  return [...list.children]
    .filter((child) => child.tagName === "LI")
    .map((item) => {
      next = listNumber(item.getAttribute("value")) ?? next;
      return { item, number: next++ };
    });
}

function serializeList(list: Element, ordered: boolean, inTableCell: boolean): string {
  const items = numberedListItems(list);
  if (items.length === 0) return "";
  // CommonMark markers stop at nine digits and only the first sets the numbering, so items
  // counted on from a valid marker stay at the limit instead of turning into paragraph text.
  let cap = Infinity;
  return `${items
    .map(({ item, number }, index) => {
      if (index === 0 || item.hasAttribute("value")) {
        cap = number <= 999_999_999 ? 999_999_999 : Infinity;
        return serializeListItem(item, ordered, number, inTableCell);
      }
      return serializeListItem(item, ordered, Math.min(number, cap), inTableCell);
    })
    .join("\n")}\n\n`;
}

function serializeQuoteBody(quote: Element, inTableCell: boolean): string {
  let content = serializeChildren(quote, inTableCell);
  if (!inTableCell) content = escapeBlockStarts(content);
  return outsideCode(content, (prose) => prose.replace(/\n{3,}/g, "\n\n")).trim();
}

function serializeBlockquote(quote: Element, inTableCell: boolean, marker = ""): string {
  const body = serializeQuoteBody(quote, inTableCell);
  const content = marker && body ? `${marker}\n${body}` : marker || body;
  if (!content) return "";
  const quoted = content
    .split("\n")
    .map((line) => (line.length > 0 ? `${BLOCK_GUARD}> ${line}` : `${BLOCK_GUARD}>`))
    .join("\n");
  return `${quoted}\n\n`;
}

function serializeInsight(insight: Element, inTableCell: boolean): string {
  const body = serializeQuoteBody(insight, inTableCell);
  return `★ Insight ${"─".repeat(37)}\n${body ? `${body}\n` : ""}${"─".repeat(49)}\n\n`;
}

/** A summary's text, with 10<sup>6</sup> kept apart from 106 as copied prose keeps it. */
function summaryText(node: Node | null): string | undefined {
  if (node?.nodeType !== Node.ELEMENT_NODE) return node?.textContent ?? undefined;
  // Marked here and written as <br> after escaping, so "Logs<br>12 files" is not "Logs12 files".
  if (node.nodeName === "BR") return CELL_LINE_BREAK;
  const text = [...node.childNodes].map((child) => summaryText(child) ?? "").join("");
  return elementScriptNumber(node as Element, text) ?? text;
}

function serializeDetails(details: Element): string {
  const summary =
    summaryText(details.querySelector(":scope > [data-markdown-details-summary]"))?.trim() ??
    "Details";
  const contentNode = details.querySelector(":scope > * [data-markdown-details-content]");
  const content = contentNode ? serializeChildren(contentNode).trim() : "";
  const open = details.getAttribute("data-markdown-details-open") === "true" ? " open" : "";
  return `<details${open}>\n<summary>${escapeHtml(summary).replaceAll(CELL_LINE_BREAK, "<br>")}</summary>${content ? `\n\n${content}` : ""}\n</details>\n\n`;
}

// Prose that would read as inline Markdown once pasted back: a backslash before punctuation,
// backticks, opening brackets, tag or autolink starts, character references, and emphasis or
// strikethrough runs (user remark-gfm sets singleTilde: false). A closing bracket stays bare:
// `\[…\]` would read as display math.
const INLINE_MARKDOWN =
  /\\(?=[!-/:-@[-`{-~\n]|$)|[`[]|<(?=[A-Za-z/!?])|&(?=#?[A-Za-z0-9]+;)|\*+|_+|~{2,}/g;
const PROSE_MARKERS = new RegExp(`${INLINE_MARKDOWN.source}|\\$`, "g");
const ESCAPED_PUNCTUATION = /\\([!-/:-@[-`{-~])/g;
export const DRIVE_COLON = /(^|\W)([A-Za-z]):(?=[\\/])/g;
const ODD_BACKSLASH = /(?:^|[^\\])(?:\\\\)*\\$/;

/** Where a word's unfinished drive path starts, after which backslashes and brackets read literally. */
function driveStartOf(word: string): number {
  // Check each word once; testing every escape's growing prefix would be quadratic.
  const drive = UNFINISHED_DRIVE_PATH.exec(word);
  return drive ? drive.index + drive[0].search(/[A-Za-z]/) + 2 : Infinity;
}

/** Escapes rendered prose so it parses back to the same text, leaving runs that cannot open or close. */
function escapeProse(text: string): string {
  const formulas = markdownMathRanges(text);
  const inFormula = (index: number) =>
    formulas.some(({ start, end }) => index >= start && index < end);
  return text.replace(/\S+/g, (word, wordOffset: number) => {
    const driveStart = driveStartOf(word);
    let bypassDrive = false;
    let prefix = "";
    let prefixCursor = 0;
    const escaped = word.replace(PROSE_MARKERS, (match: string, offset: number) => {
      // Only dollars that pair into a formula need escaping; a lone `$` stays bare.
      if (match === "$" && !inFormula(wordOffset + offset)) return match;
      const before = text[wordOffset + offset - 1];
      const after = text[wordOffset + offset + match.length];
      if (match === "\\" && after !== undefined && /[^\S\n]/.test(after)) return match;
      // A text node's edge may touch another node's markers, so it counts as neither.
      const between = (pattern: RegExp) =>
        before !== undefined && after !== undefined && pattern.test(before) && pattern.test(after);
      if (/[*_~]/.test(match[0]!) && between(/\s/)) return match;
      if (match[0] === "_" && between(/[\p{L}\p{N}]/u)) return match;
      const replacement = match.replace(/[\s\S]/g, "\\$&");
      if (offset < driveStart) {
        prefix += word.slice(prefixCursor, offset) + replacement;
        prefixCursor = offset + match.length;
      } else
        bypassDrive ||=
          match === "\\"
            ? after === undefined || after === "\n"
            : !(match.length === 1 && ODD_BACKSLASH.test(word.slice(0, offset)));
      return replacement;
    });
    if (escaped === word) return word;
    if (driveStart === Infinity || bypassDrive) return escaped.replace(DRIVE_COLON, "$1$2\\:");
    prefix += word.slice(prefixCursor, driveStart);
    return prefix.replace(DRIVE_COLON, "$1$2\\:") + word.slice(driveStart);
  });
}

const sameWebUrl = (label: string, href: string) =>
  /^https?:\/\/[^\s\p{C}<>`"\\]+(?<![?!.,:*_~';)])$/iu.test(label) &&
  parseUrl(label)?.href === (parseUrl(href)?.href ?? null);
function autolinksBare(label: string, href: string, following: () => string): boolean {
  if (!/^https?:/i.test(href)) return label === href;
  if (!sameWebUrl(label, href)) return false;
  // Ask Words where the link ends: a trailing "?" stays outside, but "?q" joins the URL.
  // A slash is never trimmed, so stop there too rather than rescanning adjacent URLs.
  // Without the app's parser, keep the older rule: GFM can absorb a following escape.
  if (measureBareLink === undefined) return !following().startsWith("\\");
  const suffix = /^[^ \t\r\n</]*\/?/.exec(following())?.[0];
  if (!suffix) return true;
  return measureBareLink(label + suffix) === label.length;
}

/**
 * How many leading characters of a text GFM links as a bare URL. The app's markdown parser owns
 * this answer; without one, a URL-shaped label links alone unless an escape follows it.
 */
let measureBareLink: ((text: string) => number | undefined) | undefined;
export function setBareLinkMeasure(measure: (text: string) => number | undefined): void {
  measureBareLink = measure;
}

const LIST_MARKER = /(?:\d{1,9}[.)]|[•◦▪‣·*+-])(?=\s)/y;

/** Clipboard HTML without the parts that do not show. */
function parsePastedHtml(html: string, dropUsuallyHidden: boolean): DocumentFragment {
  // Template contents stay inert, including resources and custom elements.
  const template = document.createElement("template");
  template.innerHTML = html;
  const fragment = template.content;
  for (const element of fragment.querySelectorAll("script, style, [hidden]")) element.remove();
  if (dropUsuallyHidden) {
    const usuallyHidden = 'title:not([style*="display"]), noscript, desc, metadata';
    for (const element of fragment.querySelectorAll(usuallyHidden)) element.remove();
  }
  for (const element of fragment.querySelectorAll<HTMLElement | SVGElement>("[style]")) {
    if (element.style.display === "none") element.remove();
  }
  // Visibility inherits, but a visible descendant can override a hidden ancestor.
  const invisible = new WeakSet<Element>();
  const nodes = document.createNodeIterator(
    fragment,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
  );
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const inheritsHidden = node.parentElement !== null && invisible.has(node.parentElement);
    if (node instanceof Text) {
      if (inheritsHidden) node.remove();
    } else if (node instanceof Element) {
      const visibility =
        node instanceof HTMLElement || node instanceof SVGElement ? node.style.visibility : "";
      if (
        visibility === "hidden" ||
        visibility === "collapse" ||
        (inheritsHidden && visibility !== "visible" && visibility !== "initial")
      ) {
        invisible.add(node);
      }
    }
  }
  return fragment;
}

// Whether a page showed these is not in the HTML, so drop them only once their text fails to match.
const mayShowHiddenText = (html: string) => /<(?:title|noscript|desc|metadata)[\s>]/i.test(html);

/** Pairs each text node with its range in the plain text; false when the two texts differ. */
function matchPastedText(
  fragment: DocumentFragment,
  plain: string,
  onMatch?: (node: Node, start: number, end: number) => void,
): boolean {
  // Match visible characters in order. The plain rendition owns line breaks and spacing.
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const characters = /\S/g;
  const markedItems = new Set<Element>();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    let start: number | undefined;
    let end = 0;
    const item = node.parentElement?.closest("li");
    for (const character of (node.textContent ?? "").matchAll(/\S/g)) {
      let match = characters.exec(plain);
      // List markers are not HTML text, but some apps write them into the plain text.
      if (match && match[0] !== character[0] && item && !markedItems.has(item)) {
        LIST_MARKER.lastIndex = match.index;
        if (LIST_MARKER.test(plain)) {
          characters.lastIndex = LIST_MARKER.lastIndex;
          match = characters.exec(plain);
        }
      }
      if (item) markedItems.add(item);
      if (match?.[0] !== character[0]) return false;
      start ??= match.index;
      end = match.index + 1;
    }
    if (start !== undefined) onMatch?.(node, start, end);
  }
  return !characters.exec(plain);
}

/** Restores link destinations only when the HTML and plain clipboard describe the same text. */
export function restorePastedMarkdownLinks(
  plain: string,
  html: string,
  dropUsuallyHidden = false,
): string {
  if (!plain || !/<a[\s>]/i.test(html)) return plain;
  const fragment = parsePastedHtml(html, dropUsuallyHidden);
  const destinations = new Map<Node, string>();
  for (const anchor of fragment.querySelectorAll("a[href]")) {
    // Linked identifiers in API docs code samples must stay literal code.
    if (anchor.closest("pre, code")) continue;
    const href = anchor.getAttribute("href")?.trim() ?? "";
    if (!/^(?:https?:\/\/|mailto:)/i.test(href)) continue;
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      continue;
    }
    const label = document.createTextNode(anchor.textContent ?? "");
    anchor.replaceWith(label);
    destinations.set(label, url.href);
  }
  if (destinations.size === 0) return plain;

  const parts: string[] = [];
  let resultEnd = 0;
  const matches = matchPastedText(fragment, plain, (node, start, end) => {
    const href = destinations.get(node);
    if (href === undefined) return;
    const label = plain.slice(start, end);
    if (autolinksBare(label, href, () => plain.slice(end))) return;
    const prefix = plain.slice(resultEnd, start).replace(/(?<!\\)((?:\\\\)*)([!\\])$/, "$1\\$2");
    parts.push(
      prefix,
      label.replace(/\S(?:[^\n]*\S)?/g, (line) => markdownAnchor(escapeProse(line), href, false)),
    );
    resultEnd = end;
  });
  if (!matches) {
    return !dropUsuallyHidden && mayShowHiddenText(html)
      ? restorePastedMarkdownLinks(plain, html, true)
      : plain;
  }
  if (parts.length === 0) return plain;
  return parts.join("") + plain.slice(resultEnd);
}

const PASTED_FORMAT_TAG =
  /<(?:b|strong|em|i|del|s|strike|code|pre|h[1-6]|ul|ol|blockquote|table)[\s>]/i;
const PASTED_FORMAT_SELECTOR =
  "b, strong, em, i, del, s, code, pre, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, table";
const INLINE_FORMAT_SELECTOR = "a, b, strong, em, i, del, s";
const PASTED_BLOCK_SELECTOR =
  "p, div, section, article, h1, h2, h3, h4, h5, h6, ul, ol, li, blockquote, pre, table, hr, dl, dt, dd";
// Blocks the serializer has no case for, so their text would run into its neighbors.
const PLAIN_BLOCK_SELECTOR =
  "address, aside, center, details, fieldset, figcaption, figure, footer, form, header, main, nav, summary";
const PASTED_ATTRIBUTES = new Set(["href", "start", "value", "type", "checked", "align"]);

function moveChildren(from: Node, to: Node): void {
  while (from.firstChild) to.appendChild(from.firstChild);
}

function unwrapElement(element: Element): void {
  while (element.firstChild) element.before(element.firstChild);
  element.remove();
}

function renameElement(element: Element, tag: string): void {
  const renamed = document.createElement(tag);
  moveChildren(element, renamed);
  element.replaceWith(renamed);
}

function wrapNode(node: ChildNode, wrapper: Element): void {
  node.replaceWith(wrapper);
  wrapper.append(node);
}

/** Google Docs writes bold, italics and strikethrough only as styles, inside one normal-weight <b>. */
function readInlineStyles(fragment: DocumentFragment): void {
  const wholeLength = (fragment.textContent ?? "").trim().length;
  for (const element of fragment.querySelectorAll<HTMLElement>("b[style], strong[style]")) {
    if (/^(?:normal|[1-4]00)$/.test(element.style.fontWeight)) unwrapElement(element);
  }
  for (const span of fragment.querySelectorAll<HTMLElement>("span[style]")) {
    const { fontWeight, fontStyle, textDecorationLine } = span.style;
    const tags = [
      /^(?:bold|[6-9]00)$/.test(fontWeight) && !span.closest("b, strong, th") ? "strong" : "",
      fontStyle === "italic" && !span.closest("em, i") ? "em" : "",
      textDecorationLine.includes("line-through") && !span.closest("s, del") ? "s" : "",
    ].filter(Boolean);
    if (tags.length === 0 || span.closest("pre, code, h1, h2, h3, h4, h5, h6")) continue;
    // Browsers put the page's own styles on a span around the whole copy.
    if ((span.textContent ?? "").trim().length === wholeLength) continue;
    for (const tag of tags) {
      const wrapper = document.createElement(tag);
      moveChildren(span, wrapper);
      span.append(wrapper);
    }
  }
}

/** Collapses source whitespace the way a browser shows it; the serializer reads it literally. */
function collapsePastedWhitespace(fragment: DocumentFragment): void {
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  const isBlock = (node: Node | null) =>
    node instanceof Element && (node.tagName === "BR" || node.matches(PASTED_BLOCK_SELECTOR));
  for (const text of texts) {
    const parent = text.parentElement;
    if (parent?.closest("pre")) continue;
    const styled = parent?.closest<HTMLElement>('[style*="white-space"]');
    if (styled && /^(?:pre|break-spaces)/.test(styled.style.whiteSpace)) {
      text.data = text.data.replaceAll("\u00a0", " ");
      continue;
    }
    const inBlock = parent === null || isBlock(parent) || parent.matches("td, th");
    const { previousSibling: before, nextSibling: after } = text;
    let data = text.data.replace(/[ \t\r\n\f\u00a0]+/g, " ");
    if (before ? isBlock(before) : inBlock) data = data.replace(/^ /, "");
    if (after ? isBlock(after) : inBlock) data = data.replace(/ $/, "");
    if (data) text.data = data;
    else text.remove();
  }
}

/** Reshapes another app's HTML into the elements the copy serializer reads. */
function normalizePastedHtml(fragment: DocumentFragment): void {
  readInlineStyles(fragment);
  for (const element of fragment.querySelectorAll("img, picture, input:not([type=checkbox])")) {
    element.remove();
  }
  for (const element of fragment.querySelectorAll("button, svg")) unwrapElement(element);
  for (const element of fragment.querySelectorAll("strike")) renameElement(element, "s");
  for (const element of fragment.querySelectorAll(PLAIN_BLOCK_SELECTOR)) {
    renameElement(element, "div");
  }
  for (const item of fragment.querySelectorAll("li")) {
    const paragraphs = item.querySelectorAll(":scope > p");
    // One paragraph per item is how Google Docs and Word write a tight list.
    if (paragraphs.length === 1) unwrapElement(paragraphs[0]!);
    if (!item.parentElement?.matches("ul, ol")) renameElement(item, "div");
  }
  for (const list of fragment.querySelectorAll("ul, ol")) {
    // Google Docs nests a list beside its item instead of inside it.
    for (const child of Array.from(list.childNodes)) {
      if (child.nodeName === "LI") continue;
      if (!child.textContent?.trim()) {
        child.remove();
        continue;
      }
      const item = child.previousSibling;
      if (item?.nodeName === "LI") item.appendChild(child);
      else wrapNode(child, document.createElement("li"));
    }
  }
  for (const table of fragment.querySelectorAll("table")) {
    const caption = table.caption;
    if (caption) {
      table.before(caption);
      renameElement(caption, "div");
    }
    const rows = [...table.rows].map((row) => [...row.cells]);
    // Layout tables, single cells and code views with a gutter are lines of text, not data.
    const isData =
      !table.querySelector("table") &&
      rows.some((cells) => cells.filter((cell) => cell.textContent?.trim()).length > 1);
    if (isData) continue;
    for (const cell of rows.flat()) {
      const line = document.createElement("div");
      moveChildren(cell, line);
      if (line.textContent?.trim()) table.before(line);
    }
    table.remove();
  }
  collapsePastedWhitespace(fragment);
  for (const pre of fragment.querySelectorAll("pre")) {
    for (const lineBreak of pre.querySelectorAll("br")) lineBreak.replaceWith("\n");
    for (const line of pre.querySelectorAll("div, p")) {
      if (line.nextSibling && !line.textContent?.endsWith("\n")) line.append("\n");
    }
  }
  for (const element of fragment.querySelectorAll("*")) {
    for (const name of element.getAttributeNames()) {
      if (!PASTED_ATTRIBUTES.has(name)) element.removeAttribute(name);
    }
    // A fence cannot go inside a table cell.
    if (element.tagName === "PRE" && !element.closest("td, th")) {
      element.setAttribute(FENCED_ATTRIBUTE, "");
    }
  }
  for (const anchor of fragment.querySelectorAll("a")) {
    const href = anchor.getAttribute("href")?.trim() ?? "";
    const url = /^(?:https?:\/\/|mailto:)/i.test(href) ? parseUrl(href) : null;
    if (url) anchor.setAttribute("href", url.href);
    else unwrapElement(anchor);
  }
  // Repeated nesting adds nothing, and moving each level onto the text below would be cubic.
  for (const element of fragment.querySelectorAll(INLINE_FORMAT_SELECTOR)) {
    if (element.parentElement?.closest(element.tagName)) unwrapElement(element);
  }
  // Markdown emphasis and links cannot span blocks or composer lines, so move them onto the text.
  for (const element of fragment.querySelectorAll(INLINE_FORMAT_SELECTOR)) {
    if (!element.textContent?.trim()) {
      unwrapElement(element);
      continue;
    }
    if (!element.querySelector(`br, ${PASTED_BLOCK_SELECTOR}`)) continue;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const targets = new Set<ChildNode>();
    while (walker.nextNode()) {
      const text = walker.currentNode as Text;
      if (text.data.trim() && !text.parentElement?.closest("pre")) {
        targets.add(text.parentElement?.closest("code") ?? text);
      }
    }
    for (const target of targets) wrapNode(target, element.cloneNode(false) as Element);
    unwrapElement(element);
  }
}

/**
 * Clipboard HTML as Markdown, or null when it has no formatting to keep. Plain text that already
 * carries markup, such as a copied Markdown message, differs from the HTML's text and is left alone.
 */
export function pastedHtmlToMarkdown(plain: string, html: string): string | null {
  if (!plain || !PASTED_FORMAT_TAG.test(html)) return null;
  let fragment = parsePastedHtml(html, false);
  if (!matchPastedText(fragment, plain)) {
    if (!mayShowHiddenText(html)) return null;
    fragment = parsePastedHtml(html, true);
    if (!matchPastedText(fragment, plain)) return null;
  }
  // Editors copy a single identifier or command as a <pre>; a fence around it would be noise.
  const pre = fragment.querySelector("pre");
  if (pre && !plain.trim().includes("\n") && pre.textContent?.trim() === plain.trim()) return null;
  normalizePastedHtml(fragment);
  if (!fragment.querySelector(PASTED_FORMAT_SELECTOR)) return null;
  return tidyMarkdown(serializeChildren(fragment));
}

function encodeBareDestination(href: string): string {
  return href.replace(/[ \p{Cc}]/gu, (char) => encodeURIComponent(char));
}

function markdownAnchor(label: string, href: string, inTableCell: boolean): string {
  const destination = escapeTablePipes(
    encodeBareDestination(href)
      .replace(/[\\()]/g, "\\$&")
      .replaceAll("&", "&amp;"),
    inTableCell,
  );
  // Prose leaves `]` bare, but inside a label it would end the label.
  // Drive paths keep backslash escapes literally, so encode `]` as a character reference there.
  const text = outsideCode(label, (prose) =>
    prose.replace(/\S+/g, (word) => {
      const driveStart = driveStartOf(word);
      return word.replace(/(?<!\\)(?:\\\\)*\]/g, (match: string, offset: number) => {
        const before = match.slice(0, -1);
        const inDrive =
          offset + match.length > driveStart ||
          (before.length === 0 &&
            /(?:^|\W)[A-Za-z]:$/.test(word.slice(Math.max(0, offset - 3), offset)));
        return inDrive ? `${before}&#93;` : `${before}\\]`;
      });
    }),
  );
  return `[${text}](${destination})`;
}

function serializeAnchor(
  anchor: Element,
  inTableCell: boolean,
  following: string,
  preceding: string,
): string {
  if (anchor.hasAttribute("data-footnote-backref")) return "";
  const markdownCopy = anchor.getAttribute("data-markdown-copy");
  if (markdownCopy !== null) return escapeTablePipes(markdownCopy, inTableCell);
  const content = serializeChildren(anchor, inTableCell);
  const href = anchor.getAttribute("href") ?? "";
  if (anchor.hasAttribute("data-footnote-ref")) return `[^${footnoteLabel(href) ?? content}]`;
  // A fragment jumps to a heading in the same message, so it stays meaningful when pasted.
  const fragment = href.startsWith("#");
  if (!fragment && !/^(?:https?:\/\/|mailto:)/i.test(href)) return content;
  const label = content.trim();
  if (!label) return content;
  // Markdown keeps spaces inside a label, so a padded link pastes back as it rendered.
  // GFM never autolinks a bare fragment.
  if (fragment || label !== content) return markdownAnchor(content, href, inTableCell);
  // The label arrives escaped; a bare address goes out as shown, since GFM links it again.
  const shown = label.replace(ESCAPED_PUNCTUATION, "$1");
  const bare =
    !/&#?[A-Za-z0-9]+;/.test(href) &&
    !(/^https?:/i.test(href) ? /[A-Za-z]$/ : /[A-Za-z0-9]$/).test(preceding) &&
    autolinksBare(shown, href, () => following);
  if (bare) return escapeTablePipes(shown, inTableCell);
  // GFM autolinks a bare address only when it fits this shape.
  if (href === `mailto:${shown}` && /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+(?<=[a-zA-Z])$/.test(shown)) {
    // A neighboring "+" or word char can become part of the local name, and a trailing word can extend the domain.
    if (!/[\w.+-]$/.test(preceding) && !/^(?:[\w-]|\.[\w-])/.test(following)) return shown;
  }
  return markdownAnchor(label, href, inTableCell);
}

/**
 * GFM splits a table row at every unescaped pipe, but its math-aware parsing
 * keeps a formula's pipes in the cell, so formula source is copied unescaped.
 */
function escapeTablePipes(text: string, inTableCell: boolean): string {
  return inTableCell ? text.replaceAll("|", "\\|") : text;
}

// Blocks whose Markdown must start on its own line. Compact raw HTML such as
// `<li>a<ul>` puts one right after text, with no line break between them, and
// `<dl><dt>a</dt><dd>b</dd>` puts each definition right after its term.
const LINE_START_TAGS = new Set([
  "ARTICLE",
  "BLOCKQUOTE",
  "DD",
  "DIV",
  "DL",
  "DT",
  "HR",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "UL",
]);
const startsLine = (node: Node) =>
  node.nodeType === Node.ELEMENT_NODE &&
  (LINE_START_TAGS.has(node.nodeName) ||
    /^H[1-6]$/.test(node.nodeName) ||
    // Chat tables and highlighted code render inside wrappers, not as a bare TABLE or PRE.
    (node as Element).hasAttribute("data-language") ||
    (node as Element).classList.contains("chat-markdown-table-container"));

const INLINE_RUN_MARKERS = new Map([
  ["STRONG", "**"],
  ["B", "**"],
  ["EM", "*"],
  ["I", "*"],
  ["DEL", "~~"],
  ["S", "~~"],
]);

function serializeInlineCode(content: string, inTableCell: boolean): string {
  if (!content) return "";
  if (inTableCell && content.includes("|")) {
    // GFM consumes one backslash before a pipe in code. An odd literal run would
    // make the escaped pipe a column break, so put just that pipe between spans.
    const spans = content.split(/(?<=(?:^|[^\\])(?:\\\\)*\\)\|/);
    return protectVerbatim(
      spans.map((span) => span && wrapInlineCode(escapeTablePipes(span, true))).join("\\|"),
    );
  }
  return protectVerbatim(wrapInlineCode(content));
}

function isIgnorableChild(node: Node, inTableCell: boolean): boolean {
  if (node.nodeType === Node.TEXT_NODE) return !(node.textContent ?? "");
  if (node.nodeType !== Node.ELEMENT_NODE) return true;
  const element = node as Element;
  if (element.hasAttribute(ALERT_LABEL) && element.parentElement?.hasAttribute(ALERT_ATTRIBUTE)) {
    return true;
  }
  if (
    element.hasAttribute("data-markdown-details") ||
    element.getAttribute("data-markdown-copy") !== null
  ) {
    return false;
  }
  return (
    isSkippedElement(element, inTableCell) ||
    (element.tagName === "CODE" && !(element.textContent ?? ""))
  );
}

function inlineRunMarker(node: Node): string | null {
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const element = node as Element;
  if (
    element.hasAttribute("data-markdown-details") ||
    element.getAttribute("data-markdown-copy") !== null
  ) {
    return null;
  }
  if (element.tagName === "CODE") {
    return isBlockCodeElement(element, element.textContent ?? "") ? null : "`";
  }
  return INLINE_RUN_MARKERS.get(element.tagName) ?? null;
}

function trailingTextOf(nodes: Iterable<Node>, inTableCell: boolean): string {
  const list = [...nodes];
  for (let i = list.length - 1; i >= 0; i--) {
    const trailing = trailingText(list[i]!, inTableCell);
    if (trailing) return trailing;
  }
  return "";
}

function trailingText(node: Node, inTableCell: boolean): string {
  if (isIgnorableChild(node, inTableCell)) return "";
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? "";
    return node.previousSibling?.nodeName === "BR" ? text.replace(/^\n/, "") : text;
  }
  const element = node as Element;
  if (element.hasAttribute("data-markdown-details")) return "\n";
  const markdownCopy = element.getAttribute("data-markdown-copy");
  if (markdownCopy !== null) {
    return element.hasAttribute("data-markdown-mermaid") ? "\n" : markdownCopy;
  }
  const tag = element.tagName;
  if (
    tag === "BR" ||
    tag === "HR" ||
    tag === "P" ||
    tag === "PRE" ||
    element.hasAttribute(ALERT_ATTRIBUTE) ||
    /^H[1-6]$/.test(tag)
  ) {
    return "\n";
  }
  if (tag === "INPUT") {
    return element.closest("li")?.querySelector(LIST_ITEM_CHECKBOX) === element ? "" : "]";
  }
  if (tag === "IMG") return element.getAttribute("alt") && element.getAttribute("src") ? ")" : "";
  if (tag === "A") {
    if (element.hasAttribute("data-footnote-backref")) return "";
    if (element.hasAttribute("data-footnote-ref")) return "]";
  }
  if (tag === "UL" || tag === "OL") return numberedListItems(element).length > 0 ? "\n" : "";
  const marker = inlineRunMarker(element);
  if (marker === "`") return "`";
  if (tag === "CODE") return element.textContent ?? "";
  const inner = trailingTextOf(element.childNodes, inTableCell);
  if (!inner) return "";
  if (marker) return marker;
  if (LINE_START_TAGS.has(tag) && tag !== "DL" && tag !== "DT" && tag !== "DD") return "\n";
  if (
    (tag === "SUP" || tag === "SUB") &&
    elementScriptNumber(element, element.textContent ?? "") !== null
  ) {
    return "²";
  }
  return inner;
}

function serializeChildren(
  node: Node,
  inTableCell = false,
  following = "",
  preceding = "",
): string {
  return serializeNodes(node.childNodes, inTableCell, following, preceding);
}

function serializeNodes(
  nodes: Iterable<Node>,
  inTableCell = false,
  following = "",
  preceding = "",
): string {
  const groups: Array<
    { kind: "node"; node: Node } | { kind: "run"; marker: string; nodes: Element[] }
  > = [];
  for (const child of nodes) {
    if (isIgnorableChild(child, inTableCell)) continue;
    const marker = inlineRunMarker(child);
    const previous = groups.at(-1);
    if (marker && previous?.kind === "run" && previous.marker === marker) {
      previous.nodes.push(child as Element);
    } else if (marker) {
      groups.push({ kind: "run", marker, nodes: [child as Element] });
    } else {
      groups.push({ kind: "node", node: child });
    }
  }

  const precedings: string[] = [];
  let before = preceding;
  for (const group of groups) {
    precedings.push(before);
    const trailing =
      group.kind === "node"
        ? trailingText(group.node, inTableCell)
        : trailingTextOf(group.nodes, inTableCell);
    if (trailing) before = trailing;
  }

  // A bare URL can absorb the next link or emphasis marker. Serialize right to left
  // so Words sees the actual Markdown that follows, without reserializing siblings.
  const parts: string[] = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i]!;
    const next =
      group.kind === "node"
        ? serializeNode(
            group.node,
            inTableCell,
            following,
            startsLine(group.node) ? "" : precedings[i]!,
          )
        : group.marker === "`"
          ? serializeInlineCode(
              group.nodes.map((element) => element.textContent ?? "").join(""),
              inTableCell,
            )
          : wrapInlineMarker(
              serializeNodes(
                group.nodes.flatMap((element) => [...element.childNodes]),
                inTableCell,
              ),
              group.marker,
            );
    parts.push(next);
    if (!next) continue;
    if (group.kind === "node" && startsLine(group.node)) following = "";
    else following = /[ \t\r\n</]/.test(next) ? next : next + following;
  }

  let out = "";
  for (const group of groups) {
    const next = parts.pop()!;
    if (next && out && !out.endsWith("\n") && group.kind === "node" && startsLine(group.node)) {
      out += "\n\n";
    }
    // Text ending in an unescaped `!` would turn a following link into an image.
    if ((next.startsWith("[") || next.startsWith(`${CODE_BOUNDARY}[`)) && out.endsWith("!")) {
      let backslashes = 0;
      while (out[out.length - 2 - backslashes] === "\\") backslashes += 1;
      if (backslashes % 2 === 0) out = out.slice(0, -1) + "\\!";
    }
    out += next;
  }
  return out;
}

function serializeNode(
  node: Node,
  inTableCell: boolean,
  following: string,
  preceding: string,
): string {
  if (node.nodeType === Node.TEXT_NODE) {
    let text = node.textContent ?? "";
    // A <br> already wrote the line ending that follows it.
    if (node.previousSibling?.nodeName === "BR") text = text.replace(/^\n/, "");
    if (text.includes("\n") && text.trim().length === 0) return "\n";
    return escapeTablePipes(escapeProse(text), inTableCell);
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const element = node as Element;
  // A callout's rendered label stands for the marker its serializer writes.
  if (element.hasAttribute(ALERT_LABEL) && element.parentElement?.hasAttribute(ALERT_ATTRIBUTE))
    return "";
  if (element.hasAttribute("data-markdown-details")) {
    return escapeTablePipes(serializeDetails(element), inTableCell);
  }
  const markdownCopy = element.getAttribute("data-markdown-copy");
  if (markdownCopy !== null) {
    // A diagram copies as its fenced source, which is code too.
    if (element.hasAttribute("data-markdown-mermaid")) {
      return verbatimBlock(escapeTablePipes(markdownCopy.trimEnd(), inTableCell));
    }
    const copy = element.hasAttribute("data-markdown-math")
      ? markdownCopy
      : escapeTablePipes(markdownCopy, inTableCell);
    return protectVerbatim(copy);
  }
  if (isSkippedElement(element, inTableCell)) return "";
  if (element.tagName === "INPUT") {
    // serializeListItem already writes the task marker before the item text.
    return element.closest("li")?.querySelector(LIST_ITEM_CHECKBOX) === element
      ? ""
      : checkboxMarker(element);
  }
  const alert = element.getAttribute(ALERT_ATTRIBUTE);
  if (alert === "insight") return serializeInsight(element, inTableCell);
  if (alert !== null) return serializeBlockquote(element, inTableCell, `[!${alert.toUpperCase()}]`);

  const headingLevel = /^H([1-6])$/.exec(element.tagName)?.[1];
  if (headingLevel) {
    // An ATX heading is one line. Setext would keep the breaks, but the composer
    // reads a `---` underline as a rule, and the underline would absorb list text above it.
    const content = serializeChildren(element, inTableCell)
      .trim()
      .replace(/[ \t]*\n[ \t]*/g, " ")
      .replace(/(^|[ \t])(#+)$/, "$1\\$2");
    return `${BLOCK_GUARD}${"#".repeat(Number(headingLevel))} ${content}\n\n`;
  }

  switch (element.tagName) {
    case "BR":
      return inTableCell ? "<br>" : "\n";
    case "HR":
      return `${BLOCK_GUARD}---\n\n`;
    case "P":
      return `${serializeChildren(element, inTableCell).trim()}\n\n`;
    case "PRE":
      return escapeTablePipes(serializeCodeBlock(element), inTableCell);
    case "CODE": {
      const content = element.textContent ?? "";
      return content ? protectVerbatim(escapeTablePipes(content, inTableCell)) : "";
    }
    case "SUP":
    case "SUB": {
      const content = serializeChildren(element, inTableCell, following, preceding);
      return elementScriptNumber(element, content) ?? content;
    }
    case "A":
      return serializeAnchor(element, inTableCell, following, preceding);
    case "SPAN":
      // Chat can wrap a link and its punctuation in a span, with the rest of "?q" outside.
      return serializeChildren(element, inTableCell, following, preceding);
    case "IMG": {
      const alt = escapeTablePipes(element.getAttribute("alt") ?? "", inTableCell);
      const src = escapeTablePipes(element.getAttribute("src") ?? "", inTableCell);
      return alt && src ? `![${alt}](${src})` : "";
    }
    case "UL":
      return serializeList(element, false, inTableCell);
    case "OL":
      return serializeList(element, true, inTableCell);
    case "BLOCKQUOTE":
      return serializeBlockquote(element, inTableCell);
    case "TABLE":
      return escapeTablePipes(serializeTable(element), inTableCell);
    case "DIV":
    case "SECTION":
    case "ARTICLE": {
      if (element.hasAttribute("data-footnotes")) {
        return [...element.querySelectorAll(":scope > ol > li")]
          .map((item, index) => {
            const label = footnoteLabel(item.getAttribute("id")) ?? index + 1;
            const body = escapeBlockStarts(serializeChildren(item, inTableCell).trim());
            return `[^${label}]: ${body.replace(/\n(?=.)/g, "\n    ")}\n\n`;
          })
          .join("");
      }
      const content = serializeChildren(element, inTableCell);
      return content && !content.endsWith("\n") ? `${content}\n` : content;
    }
    default:
      return serializeChildren(element, inTableCell, "", preceding);
  }
}

interface SoleCodeBlockScan {
  pre: Element | null;
  other: boolean;
}

function scanForSoleCodeBlock(node: Node, scan: SoleCodeBlockScan): void {
  for (const child of node.childNodes) {
    if (scan.other) return;
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.textContent ?? "").trim().length > 0) scan.other = true;
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const element = child as Element;
    // Explicit markdown still counts on skipped tags such as file-chip buttons.
    if (element.hasAttribute("data-markdown-details")) {
      scan.other = true;
      continue;
    }
    const markdownCopy = element.getAttribute("data-markdown-copy");
    if (markdownCopy !== null) {
      if (markdownCopy.trim().length > 0) scan.other = true;
      continue;
    }
    if (isSkippedElement(element)) continue;
    if (element.tagName === "PRE") {
      if (scan.pre) scan.other = true;
      else scan.pre = element;
      continue;
    }
    if (element.tagName === "IMG" || element.tagName === "HR") {
      scan.other = true;
      continue;
    }
    if (element.tagName === "LI") {
      const preBeforeItem = scan.pre;
      scanForSoleCodeBlock(element, scan);
      if (!scan.other && scan.pre === preBeforeItem) scan.other = true;
      continue;
    }
    scanForSoleCodeBlock(element, scan);
  }
}

// Selecting a block's final newline pulls in its closing pre even when only code was highlighted.
function soleCodeBlock(container: Node): Element | null {
  const scan: SoleCodeBlockScan = { pre: null, other: false };
  scanForSoleCodeBlock(container, scan);
  return scan.other ? null : scan.pre;
}

function tidyMarkdown(markdown: string): string {
  // Odd parts are code, kept verbatim, so a selection that starts or ends inside
  // code keeps that code's leading and trailing whitespace.
  const parts = escapeBlockStarts(markdown).split(CODE_BOUNDARY);
  const last = parts.length - 1;
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return part;
      let prose = part.replace(/[ \t]+(?=\n)/g, "").replace(/\n{3,}/g, "\n\n");
      if (index === 0) prose = prose.trimStart();
      if (index === last) prose = prose.trimEnd();
      return prose;
    })
    .join("");
}

export function serializeRenderedMarkdownFragment(container: Node): string {
  const codeBlock = soleCodeBlock(container);
  if (codeBlock) return (codeBlock.textContent ?? "").replace(/\n$/, "");
  return tidyMarkdown(serializeChildren(container));
}

export function serializeTableElementToMarkdown(table: Element): string {
  // Raw HTML can put a pre in a cell; with no tidy pass here, drop its markers.
  return serializeTable(table).replaceAll(CODE_BOUNDARY, "").trim();
}

// The wrapper wordsHast puts on every formula it renders. The sanitizer drops
// the attribute from authored HTML.
const MATH_SELECTOR = "[data-markdown-math]";

export function mathWrapperOf(element: Element | null): Element | null {
  return element?.closest(MATH_SELECTOR) ?? null;
}

/** A cell's text on one line, with each formula as its TeX. */
function csvCellText(cell: Element): string {
  const parts: string[] = [];
  collectHtmlCellText(cell, parts, false);
  return parts.join("").replace(/[\u0001\u0002]+/g, " ");
}

function csvCell(value: string): string {
  // Edge spaces from inline code are quoted so a CSV reader keeps them.
  return /[",\n\u2028\u2029]/.test(value) || value !== value.trim()
    ? `"${value.replaceAll('"', '""')}"`
    : value;
}

export function serializeTableElementToCsv(table: Element): string {
  // Spanned slots stay as empty fields, so values after a span stay under their headers.
  return tableGrid(table)
    .map((row) => Array.from(row, (slot) => csvCell(slot?.text ?? "")).join(","))
    .join("\n");
}

// CJK, emoji, flags and keycaps count as two columns: close enough to East Asian Width for chat fonts.
// The ranges skip nonspacing marks that would make a narrow base look wide.
// Symbols such as ™, © and ↔ show as text, one column, unless a variation selector makes them emoji.
const WIDE_GRAPHEME =
  /\p{Emoji_Presentation}|\ufe0f|\p{Regional_Indicator}|\u20e3|[\u1100-\u115f\u2e80-\u3029\u302e-\u3098\u309b-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{16fe3}\u{16ff0}-\u{191d2}\u{1aff0}-\u{1b2fb}\u{20000}-\u{2fffd}\u{30000}-\u{3fffd}]/u;
let graphemes: Intl.Segmenter | undefined;

function monospaceWidth(text: string): number {
  if (/^[ -~]*$/.test(text)) return text.length;
  // oxlint-disable-next-line t3code/no-hermes-unsupported-apis -- web-only subpath export
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let width = 0;
  for (const { segment } of graphemes.segment(text)) width += WIDE_GRAPHEME.test(segment) ? 2 : 1;
  return width;
}

function padToWidth(text: string, width: number, align: string): string {
  const gap = width - monospaceWidth(text);
  if (align === "right") return " ".repeat(gap) + text;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    return " ".repeat(left) + text + " ".repeat(gap - left);
  }
  return text + " ".repeat(gap);
}

/** Each rendered row's cells by column; a spanned slot repeats its cell with empty text. */
function tableGrid(table: Element): Array<Array<{ text: string; cell: Element }>> {
  // Lay cells onto the grid the table renders, so values after a span stay under their headers.
  // As in the HTML table model, a row group bounds every rowspan and an empty row still takes a row.
  // Row groups in document order, with footers last as rendered; consecutive rows directly in
  // the table form one group.
  const groups: Element[][] = [];
  const footers: Element[][] = [];
  let looseRows: Element[] | undefined;
  for (const child of table.children) {
    if (child.tagName === "TR") {
      if (!looseRows) groups.push((looseRows = []));
      looseRows.push(child);
      continue;
    }
    looseRows = undefined;
    if (TABLE_SECTION_TAGS.has(child.tagName)) {
      const rows = [...child.children].filter((row) => row.tagName === "TR");
      (child.tagName === "TFOOT" ? footers : groups).push(rows);
    }
  }
  for (const footer of footers) groups.push(footer);
  const grid: Array<{ slots: Array<{ text: string; cell: Element }>; hasCells: boolean }> = [];
  for (const groupRows of groups) {
    const start = grid.length;
    for (const _ of groupRows) grid.push({ slots: [], hasCells: false });
    groupRows.forEach((row, offset) => {
      const gridRow = grid[start + offset]!;
      let column = 0;
      for (const cell of row.children) {
        if (cell.tagName !== "TH" && cell.tagName !== "TD") continue;
        gridRow.hasCells = true;
        while (gridRow.slots[column]) column++;
        // Collapse prose, then restore code's verbatim spacing, which collection kept as nonbreaking spaces.
        const text = csvCellText(cell)
          .replaceAll(CELL_NBSP, " ")
          .replace(COLLAPSIBLE_WHITESPACE, " ")
          .replace(/^ +| +$/g, "")
          .replaceAll("\u00a0", " ");
        const colSpan = Math.max(1, tableCellSpan(cell, "colSpan", "colspan"));
        const remaining = groupRows.length - offset;
        // rowspan="0" runs to the end of its row group.
        const rowSpan = Math.min(tableCellSpan(cell, "rowSpan", "rowspan") || remaining, remaining);
        for (let down = 0; down < rowSpan; down++) {
          for (let across = 0; across < colSpan; across++) {
            grid[start + offset + down]!.slots[column + across] = {
              text: down === 0 && across === 0 ? text : "",
              cell,
            };
          }
        }
        column += colSpan;
      }
    });
  }
  return grid.filter((gridRow) => gridRow.hasCells).map((gridRow) => gridRow.slots);
}

/**
 * Space-aligned columns for chat apps. The plain text is a code fence, which WhatsApp and
 * Slack show monospaced; rich targets (Teams, Slack) paste the HTML flavor as a code block.
 */
export function serializeTableElementForChat(table: Element): MarkdownClipboardPayload {
  const rows = tableGrid(table);
  if (rows.length === 0) return { text: "", html: "" };
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const texts = rows.map((gridRow) =>
    Array.from({ length: columns }, (_, column) => gridRow[column]?.text ?? ""),
  );
  const widths = Array.from({ length: columns }, (_, column) =>
    texts.reduce((max, cells) => Math.max(max, monospaceWidth(cells[column] ?? "")), 1),
  );
  const aligns = widths.map((_, column) => {
    const header = rows[0]?.[column]?.cell as HTMLElement | undefined;
    return header?.style?.textAlign || header?.getAttribute("align") || "";
  });
  const line = (cells: string[]) =>
    widths
      .map((width, column) => padToWidth(cells[column] ?? "", width, aligns[column] ?? ""))
      .join("  ")
      .trimEnd();
  const [header = [], ...body] = texts;
  const lines = [
    line(header),
    widths.map((width) => "-".repeat(width)).join("  "),
    ...body.map(line),
  ];
  const aligned = lines.join("\n");
  const fence = codeFenceFor(aligned);
  return {
    text: `${fence}\n${aligned}\n${fence}`,
    html: `<meta charset="utf-8"><pre>${escapeHtml(aligned)}</pre>`,
  };
}

const TABLE_SECTION_TAGS = new Set(["THEAD", "TBODY", "TFOOT"]);
// Elements that start a new line inside a copied cell.
const HTML_CELL_BLOCK_TAGS = new Set([
  "ARTICLE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HR",
  "LI",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TR",
  "UL",
]);

// Inline and theme-independent: mail clients and editors drop stylesheets, and a
// copy from the dark theme must still read on a white page. Header cells set their
// own text color so the light band stays readable in a dark paste target.
const HTML_TABLE_STYLE = "border-collapse:collapse";
const HTML_CELL_STYLE = "border:1px solid #d0d7de;padding:6px 12px;vertical-align:top";
const HTML_HEADER_CELL_STYLE = `${HTML_CELL_STYLE};background-color:#f6f8fa;color:#1f2328;font-weight:600`;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Markers in collected cell text: a block edge is a soft line boundary, a break is a <br>.
const CELL_BLOCK_EDGE = "\u0001";
const CELL_LINE_BREAK = "\u0002";
// A nonbreaking space in prose: HTML keeps it, plain text folds it like other spacing.
const CELL_NBSP = "\u0003";
// HTML's collapsible whitespace; a nonbreaking space is content.
const COLLAPSIBLE_WHITESPACE = /[ \t\n\r\f]+/g;

/** Linked footnotes and other markup inside <sup> or <sub> are left alone. */
function elementScriptNumber(element: Element, text: string): string | null {
  return element.children.length ? null : scriptNumber(element.tagName, text);
}

/** Preformatted text keeps its lines and spacing as breaks and nonbreaking spaces. */
function preformattedCellText(text: string): string {
  return text
    .replace(/\r\n?|\n/g, CELL_LINE_BREAK)
    .replaceAll("\t", "\u00a0".repeat(4))
    .replaceAll(" ", "\u00a0");
}

const imageLabelEnds = new WeakMap<string[], number>();
// The number each ordered list item shows, set when its list is reached.
const listItemNumbers = new WeakMap<Element, number>();

/** Collects a cell's text with block edges and breaks marked, and each formula as its TeX. */
function collectHtmlCellText(node: Node, parts: string[], preformatted: boolean): void {
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = child.textContent ?? "";
      parts.push(preformatted ? preformattedCellText(text) : text.replaceAll("\u00a0", CELL_NBSP));
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const element = child as Element;
    if (element.tagName === "IMG") {
      const alt = element.getAttribute("alt");
      if (alt && !isSkippedElement(element, true) && !element.hasAttribute("hidden")) {
        // Adjacent badges are separate labels, not "buildcoverage"; an empty one adds nothing.
        const end = imageLabelEnds.get(parts);
        const adjacent = end !== undefined && parts.slice(end).every((part) => part === "");
        parts.push(adjacent ? ` ${alt}` : alt);
        imageLabelEnds.set(parts, parts.length);
      }
      continue;
    }
    // A details summary renders as its toggle button, yet its text is what the cell shows.
    const kept =
      element.hasAttribute("data-markdown-copy") ||
      element.hasAttribute("data-markdown-details-summary");
    if (isSkippedElement(element, true) && !kept) continue;
    if (element.tagName === "INPUT") {
      parts.push(checkboxMarker(element));
      continue;
    }
    if (element.hasAttribute("data-footnote-ref")) {
      // Bracketed so a reference after a number ("12" + "1") does not copy as "121".
      parts.push("[");
      collectHtmlCellText(element, parts, preformatted);
      parts.push("]");
      continue;
    }
    if (element.hasAttribute("data-markdown-math")) {
      parts.push(element.getAttribute("data-markdown-copy")?.trim() ?? "");
      continue;
    }
    const scripted = elementScriptNumber(element, element.textContent ?? "");
    if (scripted !== null) {
      parts.push(
        preformatted ? preformattedCellText(scripted) : scripted.replaceAll("\u00a0", CELL_NBSP),
      );
      continue;
    }
    if (element.tagName === "BR") {
      parts.push(CELL_LINE_BREAK);
      continue;
    }
    if (element.tagName === "PRE") {
      const code: string[] = [];
      collectHtmlCellText(element, code, true);
      // A code block's closing newline ends the block, not a blank line.
      parts.push(CELL_BLOCK_EDGE, code.join("").replace(/\u0002$/, ""), CELL_BLOCK_EDGE);
      continue;
    }
    if (element.tagName === "CODE") {
      // Inline code is verbatim too: repeated spaces can be the value being copied.
      collectHtmlCellText(element, parts, true);
      continue;
    }
    if (element.tagName === "OL") {
      // Lettered, reversed and nested lists (lower-alpha in chat) and task items (the checkbox
      // replaces the marker) do not show these numbers.
      const shown =
        !["type", "reversed"].some((name) => element.hasAttribute(name)) &&
        !element.parentElement?.closest("ol");
      for (const { item, number } of numberedListItems(element)) {
        if (shown && !item.classList.contains("task-list-item")) listItemNumbers.set(item, number);
        else listItemNumbers.delete(item);
      }
    }
    const number = listItemNumbers.get(element);
    if (number !== undefined) {
      // As in the Markdown copy, an item keeps its number, before any paragraph it starts with.
      const item: string[] = [];
      collectHtmlCellText(element, item, preformatted);
      const text = item.join("").replace(/^[\u0001 \t\n\r\f]+/, "");
      parts.push(CELL_BLOCK_EDGE, `${number}. ${text}`, CELL_BLOCK_EDGE);
      continue;
    }
    // Cells of a nested table stay apart on their row's line.
    const separator = element.tagName === "TD" || element.tagName === "TH" ? " " : "";
    const boundary = HTML_CELL_BLOCK_TAGS.has(element.tagName) ? CELL_BLOCK_EDGE : separator;
    parts.push(boundary);
    collectHtmlCellText(element, parts, preformatted);
    parts.push(boundary);
  }
}

/**
 * Every explicit break stays a <br>, including repeated and edge ones. Block edges
 * become one break between content, and none where a break already ends the line.
 */
function htmlCellContent(cell: Element): string {
  const parts: string[] = [];
  collectHtmlCellText(cell, parts, false);
  const tokens = parts
    .join("")
    .replace(COLLAPSIBLE_WHITESPACE, " ")
    .split(/([\u0001\u0002])/);
  let html = "";
  let atLineStart = true;
  let pendingBlockEdge = false;
  for (const token of tokens) {
    if (token === CELL_LINE_BREAK) {
      html += "<br>";
      atLineStart = true;
      pendingBlockEdge = false;
    } else if (token === CELL_BLOCK_EDGE) {
      pendingBlockEdge = true;
    } else {
      // A break, a block edge or the cell's end is on each side of a text token.
      const text = token.replace(/^ +| +$/g, "");
      if (!text) continue;
      if (pendingBlockEdge && !atLineStart) html += "<br>";
      html += escapeHtml(text.replaceAll(CELL_NBSP, "\u00a0")).replaceAll("\u00a0", "&nbsp;");
      atLineStart = false;
      pendingBlockEdge = false;
    }
  }
  return html;
}

/** Physical alignment for a paste target; logical values follow the table direction. */
function htmlCellAlignment(align: string, rtl: boolean): string {
  switch (align) {
    case "left":
    case "center":
    case "right":
    case "justify":
      return align;
    case "start":
      return rtl ? "right" : "left";
    case "end":
      return rtl ? "left" : "right";
    default:
      return "";
  }
}

/** HTML's non-negative integer parsing: leading digits count, anything invalid is 1. */
function parseTableSpan(value: string | null): number {
  const span = Number.parseInt(value ?? "", 10);
  return Number.isNaN(span) || span < 0 ? 1 : span;
}

// The DOM normalizes spans; the attribute fallback covers non-DOM callers.
function tableCellSpan(
  cell: Element,
  property: "colSpan" | "rowSpan",
  attribute: "colspan" | "rowspan",
): number {
  const span = (cell as Partial<HTMLTableCellElement>)[property];
  return typeof span === "number" ? span : parseTableSpan(cell.getAttribute(attribute));
}

function htmlSpanAttributes(cell: Element): string {
  const columns = tableCellSpan(cell, "colSpan", "colspan");
  const rows = tableCellSpan(cell, "rowSpan", "rowspan");
  let attributes = columns > 1 ? ` colspan="${columns}"` : "";
  // rowspan="0" runs to the end of its section.
  if (rows !== 1) attributes += ` rowspan="${rows}"`;
  return attributes;
}

function htmlTableCell(cell: Element, rtl: boolean): string {
  const tag = cell.tagName === "TH" ? "th" : "td";
  // An absent inline style reads as "", so fall back to the align attribute on any falsy value.
  const align = (cell as HTMLElement).style?.textAlign || cell.getAttribute("align") || "";
  // Header cells default to the start side like the chat; paste targets would center them.
  const textAlign = htmlCellAlignment(align || (tag === "th" ? "start" : ""), rtl);
  const style = `${tag === "th" ? HTML_HEADER_CELL_STYLE : HTML_CELL_STYLE}${textAlign ? `;text-align:${textAlign}` : ""}`;
  // Bare text, no <p>: Word would drop its 8pt gap but switch to its web font.
  return `<${tag} style="${style}"${htmlSpanAttributes(cell)}>${htmlCellContent(cell)}</${tag}>`;
}

function htmlTableSection(tag: string, rows: ReadonlyArray<Element>, rtl: boolean): string[] {
  let hasCells = false;
  const lines = rows.map((row) => {
    const cells = [...row.children].filter(
      (cell) => cell.tagName === "TH" || cell.tagName === "TD",
    );
    const html = cells.map((cell) => htmlTableCell(cell, rtl)).join("");
    hasCells ||= cells.length > 0;
    return `    <tr>${html}</tr>`;
  });
  return hasCells ? [`  <${tag}>`, ...lines, `  </${tag}>`] : [];
}

/**
 * Inline-styled `<table>` markup without app chrome, so rich paste targets get a table.
 * Sections, header cells, spans, line breaks, direction, and alignment follow the source.
 * Cell content is text: inline formatting and link targets are not copied.
 */
export function serializeTableElementToHtml(table: Element): string {
  const direction = table.getAttribute("dir");
  const rtl =
    direction === "rtl" ||
    (direction !== "ltr" &&
      table.ownerDocument?.defaultView?.getComputedStyle(table).direction === "rtl");
  const lines: string[] = [];
  let looseRows: Element[] = [];
  const flushLooseRows = () => {
    for (const line of htmlTableSection("tbody", looseRows, rtl)) lines.push(line);
    looseRows = [];
  };
  for (const child of table.children) {
    if (child.tagName === "TR") {
      looseRows.push(child);
      continue;
    }
    if (!TABLE_SECTION_TAGS.has(child.tagName)) continue;
    flushLooseRows();
    const rows = [...child.children].filter((row) => row.tagName === "TR");
    for (const line of htmlTableSection(child.tagName.toLowerCase(), rows, rtl)) lines.push(line);
  }
  flushLooseRows();
  const open = `<table dir="${rtl ? "rtl" : "ltr"}" style="${HTML_TABLE_STYLE}">`;
  return lines.length > 0 ? [open, ...lines, "</table>"].join("\n") : "";
}

function mermaidSourceHtml(source: string) {
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = source.trim();
  pre.appendChild(code);
  return pre;
}

function mathSourceElement(wrapper: Element): Element {
  const code = document.createElement("code");
  code.textContent = wrapper.getAttribute("data-markdown-copy")?.trim() ?? "";
  if (wrapper.getAttribute("data-markdown-math") !== "display") return code;
  const pre = document.createElement("pre");
  pre.append(code);
  return pre;
}

function sanitizedHtmlFrom(container: Element): string {
  for (const diagram of container.querySelectorAll("[data-markdown-mermaid]")) {
    const source = diagram.getAttribute("data-markdown-copy");
    if (source !== null) diagram.replaceChildren(mermaidSourceHtml(source));
  }
  for (const wrapper of container.querySelectorAll(MATH_SELECTOR)) {
    wrapper.replaceWith(mathSourceElement(wrapper));
  }
  // A details summary renders as its toggle button, which is dropped below with other controls.
  for (const summary of container.querySelectorAll("[data-markdown-details-summary]")) {
    const paragraph = document.createElement("p");
    paragraph.append(...summary.childNodes);
    summary.replaceWith(paragraph);
  }
  // Attachments and skills render as button chips, whose names belong to the sentence.
  for (const label of container.querySelectorAll(
    'button:not(.chat-markdown-file-link) > [data-slot="context-chip-label"]',
  )) {
    label.parentElement!.replaceWith(label);
  }
  for (const node of container.querySelectorAll(SANITIZED_HTML_SELECTOR)) {
    if (
      node.classList.contains("chat-markdown-file-link") ||
      node.closest(".chat-markdown-file-link")
    ) {
      if (node.getAttribute("aria-hidden") === "true" || node.localName === "svg") {
        node.remove();
      }
      continue;
    }
    if (node.tagName === "INPUT" && !isSkippedElement(node, true)) {
      node.replaceWith(checkboxMarker(node));
      continue;
    }
    node.remove();
  }
  return `<meta charset="utf-8">${container.innerHTML}`;
}

const TABLE_CONTAINERS = new Set(["TABLE", "THEAD", "TBODY", "TFOOT", "TR"]);

function isList(node: Node): node is HTMLOListElement | HTMLUListElement {
  return node instanceof Element && (node.tagName === "OL" || node.tagName === "UL");
}

// GitHub alert callouts render as a wrapper div and copy as a quote with their marker.
const isQuote = (node: Node | null): node is Element =>
  node instanceof Element && (node.tagName === "BLOCKQUOTE" || node.hasAttribute(ALERT_ATTRIBUTE));

function enclosingQuotes(from: Element | null): Element[] {
  const quotes: Element[] = [];
  for (let parent = from; parent; parent = parent.parentElement) {
    if (parent.tagName !== "LI" && !isList(parent) && !isQuote(parent)) break;
    if (isQuote(parent)) quotes.push(parent);
  }
  return quotes;
}

function enclosingWrappers(node: Node, range: Range): Element[] {
  const ref = (node instanceof Element ? node : node.parentElement)?.closest("[data-footnote-ref]");
  if (ref) return [ref];
  if (isList(node) && node.parentElement?.hasAttribute("data-footnotes")) {
    return [node, node.parentElement];
  }
  // Blocks copied within one quote or callout, nested quotes included, keep their `>` markers.
  if (isList(node) || isQuote(node)) return [node, ...enclosingQuotes(node.parentElement)];
  if (node instanceof HTMLLIElement && [...range.cloneContents().children].some(startsLine)) {
    const quotes = enclosingQuotes(node.parentElement);
    if (quotes.length > 0) return [node, ...quotes];
  }
  if (!(node instanceof Element) || !TABLE_CONTAINERS.has(node.tagName)) return [];
  const wrappers: Element[] = [];
  for (let current: Element | null = node; current; current = current.parentElement) {
    if (!TABLE_CONTAINERS.has(current.tagName)) return [];
    wrappers.push(current);
    if (current.tagName !== "TABLE") continue;
    const container = current.closest(".chat-markdown-table-container") ?? current;
    return [...wrappers, ...enclosingQuotes(container.parentElement)];
  }
  return [];
}

const hasTableContent = (element: Element): boolean =>
  Boolean(element.textContent?.trim()) ||
  element.querySelector("img, [data-markdown-copy], input") !== null;

// An endpoint can clone empty item or table wrappers at any nesting depth.
function emptyListBoundary(
  ancestor: Node,
  node: Node,
  offset: number,
  side: "start" | "end",
): Element | null {
  const next = (node: Node) => (side === "start" ? node.nextSibling : node.previousSibling);
  if (node instanceof Text && offset !== (side === "start" ? node.length : 0)) return null;

  let boundary: Element | null = null;
  let remaining = node.childNodes[side === "start" ? offset : offset - 1] ?? null;
  while (node !== ancestor && node.parentNode) {
    for (let sibling = remaining; sibling; sibling = next(sibling)) {
      if (sibling instanceof Text && !sibling.data.trim()) continue;
      if (
        sibling instanceof Element &&
        isSkippedElement(sibling, Boolean(sibling.parentElement?.closest("td, th"))) &&
        !sibling.hasAttribute("data-markdown-copy") &&
        !sibling.hasAttribute("data-markdown-details")
      ) {
        continue;
      }
      return boundary;
    }
    // A block copied from its attribute, like a diagram, holds only skipped chrome yet is selected.
    if (node instanceof Element && node.hasAttribute("data-markdown-copy")) return boundary;
    if (node instanceof Element && node.tagName === "LI" && isList(node.parentNode)) {
      boundary = node;
    } else if (boundary && isList(node)) {
      boundary = node;
    } else if (
      node instanceof Element &&
      ((node.tagName === "TD" || node.tagName === "TH") && node.parentElement?.tagName === "TR"
        ? hasTableContent(node)
        : TABLE_CONTAINERS.has(node.tagName) && (boundary !== null || hasTableContent(node)))
    ) {
      boundary = node;
    } else if (node instanceof Element && startsLine(node) && !node.closest("table")) {
      // A triple-click ends at the start of the next block; cloned, it copies as an empty shell.
      boundary = node;
    }
    remaining = next(node);
    node = node.parentNode;
  }
  return boundary;
}

/** Clones the selection and restores enclosing list markers and table wrappers. */
function cloneWithListMarkers(range: Range, container: Element): void {
  const originalAncestor = range.commonAncestorContainer;
  const start = emptyListBoundary(
    originalAncestor,
    range.startContainer,
    range.startOffset,
    "start",
  );
  const end = emptyListBoundary(originalAncestor, range.endContainer, range.endOffset, "end");
  if (start || end) {
    range = range.cloneRange();
    if (start) range.setStartAfter(start);
    if (end) range.setEndBefore(end);
  }
  const ancestor = range.commonAncestorContainer;
  const wrappers = enclosingWrappers(ancestor, range);
  container.appendChild(range.cloneContents());
  let item: Element | null = null;
  // Items or table rows copied within one container clone without their enclosing wrapper tags.
  for (const wrapper of wrappers) {
    const copy = wrapper.cloneNode(false) as Element;
    copy.append(...container.childNodes);
    container.replaceChildren(copy);
    if (wrapper.tagName === "LI") item = copy;
  }
  // The start's ancestors below the cloned top clone as the fragment's first-child chain.
  const top = wrappers[0]?.parentNode ?? ancestor;
  const chain: Node[] = [];
  for (let node: Node | null = range.startContainer; node && node !== top; node = node.parentNode) {
    chain.unshift(node);
  }
  let clone: Node | null = container;
  for (let depth = 1; depth < wrappers.length; depth += 1) clone = clone?.firstChild ?? null;
  // A row copied from mid-row lacks its earlier cells; padding waits so the chain walk stays intact.
  const rowPadding: Array<[Element, Element]> = [];
  // Checkboxes before a mid-item start also wait, since they go in front of the first child.
  const taskBoxes: Array<[Element, Element]> = [];
  for (const [depth, source] of chain.entries()) {
    clone = clone?.firstChild ?? null;
    if (!(clone instanceof Element) || !(source instanceof Element)) continue;
    const firstCopied = chain[depth + 1] ?? source.childNodes[range.startOffset];
    if (source.tagName === "TR" && firstCopied instanceof Element) {
      rowPadding.push([clone, firstCopied]);
    }
    if (source.tagName === "LI" && clone.tagName === "LI") {
      const checkbox = source.querySelector(LIST_ITEM_CHECKBOX);
      if (checkbox && !clone.querySelector(LIST_ITEM_CHECKBOX)) {
        taskBoxes.push([clone, checkbox]);
      }
      continue;
    }
    if (source.tagName !== "OL" || !firstCopied) continue;
    const shown = numberedListItems(source).find(
      ({ item }) =>
        item === firstCopied ||
        firstCopied.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const cloned = numberedListItems(clone)[0];
    if (shown && cloned && shown.number !== cloned.number) {
      clone.setAttribute("start", String(shown.number));
    }
  }
  // The item copied into its own sub-list loses its marker; left in, it pastes as an orphan item.
  if (item) {
    item.querySelector(LIST_ITEM_CHECKBOX)?.remove();
    item.replaceWith(...item.childNodes);
  }
  for (const [copy, checkbox] of taskBoxes) {
    const first = copy.firstElementChild;
    const line = checkbox.parentElement?.tagName === "P" && first?.tagName === "P" ? first : copy;
    line.prepend(checkbox.cloneNode(false), " ");
  }
  for (const [row, firstCell] of rowPadding) {
    const table = row.closest("table");
    if (!table || table.querySelectorAll(":scope > tr, :scope > * > tr").length < 2) continue;
    for (let cell = firstCell.previousElementSibling; cell; cell = cell.previousElementSibling) {
      row.prepend(cell.cloneNode(false));
    }
  }
  if (wrappers.some((wrapper) => wrapper.tagName === "TABLE")) {
    const cells = container.querySelectorAll("th, td");
    if (cells.length === 1) container.replaceChildren(...cells[0]!.childNodes);
  }
  // Copied without its table, a cell's checkbox would be skipped instead of copied as its marker.
  const ancestorElement = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  if (!ancestorElement?.closest("table") || container.querySelector(":scope > table")) return;
  for (const box of container.querySelectorAll(
    'input[type="checkbox"]:not(li > input, li > p > input)',
  )) {
    box.setAttribute("data-markdown-copy", checkboxMarker(box));
  }
}

export function chatMarkdownClipboardPayload(
  selection: Selection,
): MarkdownClipboardPayload | null {
  const texts: string[] = [];
  const htmls: string[] = [];
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    if (range.collapsed) continue;
    const container = document.createElement("div");
    cloneWithListMarkers(range, container);
    // The indentation typed at a line start only shows; pasted, it would turn lines into code.
    for (const indentation of container.querySelectorAll("[data-leading-whitespace]")) {
      indentation.remove();
    }
    const ancestor = range.commonAncestorContainer;
    const ancestorElement =
      ancestor.nodeType === Node.ELEMENT_NODE ? (ancestor as Element) : ancestor.parentElement;
    const diagramSource = ancestorElement
      ?.closest("[data-markdown-mermaid]")
      ?.getAttribute("data-markdown-copy");
    if (diagramSource != null) {
      const text = diagramSource.trim();
      if (!text) continue;
      texts.push(text);
      container.replaceChildren(mermaidSourceHtml(diagramSource));
      htmls.push(sanitizedHtmlFrom(container));
      continue;
    }
    // A range inside a formula would clone only KaTeX's glyphs, not the wrapper holding the TeX.
    const math = mathWrapperOf(ancestorElement);
    if (math) {
      texts.push(math.getAttribute("data-markdown-copy")?.trim() ?? "");
      htmls.push(`<meta charset="utf-8">${mathSourceElement(math).outerHTML}`);
      continue;
    }
    // A range inside one code element clones only its text, which would otherwise be escaped as prose.
    if (ancestorElement?.closest("pre, code")) {
      const text = range.toString();
      if (text) {
        texts.push(text);
        htmls.push(sanitizedHtmlFrom(container));
      }
      continue;
    }
    const text = serializeRenderedMarkdownFragment(container);
    if (!text) continue;
    texts.push(text);
    htmls.push(sanitizedHtmlFrom(container));
  }
  if (texts.length === 0) return null;
  return { text: texts.join("\n\n"), html: htmls.join("") };
}
