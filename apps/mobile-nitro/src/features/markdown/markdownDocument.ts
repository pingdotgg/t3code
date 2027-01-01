import { appLinkIcon } from "@t3tools/client-runtime/app-links";
import {
  applyMarkdownEdits,
  type MarkdownEdit,
  markdownHasHtml,
  type MarkdownNode,
  markdownWithHtml,
  parseMarkdownSource,
  splitLeadingBom,
} from "@t3tools/client-runtime/markdown-html";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { splitCodexArtifactTemplateMarkdown } from "@t3tools/shared/codexMarkdownDirectives";
import { fileLinkLabel } from "@t3tools/shared/fileLinks";
import { markdownWithWholeDisplayMath, mayContainMath } from "@t3tools/shared/markdownDisplayMath";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import {
  bareMarkdownLinkDestinationEnd,
  decodeMarkdownString,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  INLINE_CODE_FILE_LINK_REGEX,
  inlineCodeFileLinkRegexFor,
  isInlineCodeFileLink,
  markdownLinkDestinationScanner,
  maskMultilineCodeSpans,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
  visitMarkdownLines,
} from "@t3tools/shared/markdownLinks";
import { scriptNumber } from "@t3tools/shared/scriptNumber";
import {
  markdownWithNativeAutolinks as wrapNativeAutolinks,
  mayShareUnfinishedHtmlTag,
} from "@t3tools/shared/markdownNativeAutolinks";
import { markdownWithProseFileLinks } from "@t3tools/shared/markdownProseFileLinks";
import { createMarkdownBlockFold } from "@t3tools/shared/markdownStreamBlocks";

// apps/mobile's useEnrichedLinkVariants pill geometry.
const PILL = { radius: 6, paddingHorizontal: 5, paddingVertical: 2 };

/**
 * One entry of the native view's `linksJson`. `icon` is a path in the module's bundled `icons`
 * folder or a signed host icon URL. With a `pill` the link is one unbreakable box showing
 * `label`. Without one, it keeps its own text behind the icon and wraps.
 */
export interface MarkdownLinkEntry {
  readonly url: string;
  /** An ICU regex over the link's URL, which the iOS view prefers to `url`. */
  readonly pattern?: string;
  readonly color: string;
  readonly fontFamily?: string;
  readonly icon?: string;
  readonly iconTint?: string;
  readonly appLink?: true;
  readonly pill?: {
    readonly label: string;
    readonly radius: number;
    readonly paddingHorizontal: number;
    readonly paddingVertical: number;
  };
}

/** A pill showing `label` in place of the link's text. */
export function markdownLinkPill(label: string): NonNullable<MarkdownLinkEntry["pill"]> {
  return { label, ...PILL };
}

/** Two `linksJson` arrays as one, `first`'s entries in front; neither is parsed. */
export function joinLinksJson(first: string, second: string): string {
  if (first === "") return second;
  if (second === "") return first;
  return `${first.slice(0, -1)},${second.slice(1)}`;
}
// A digit after the colon is a line (`Makefile:3`), not a scheme; drive paths (`C:/`) stay out.
const SCHEME = /^[a-z][a-z\d+.-]*:(?!\d)/i;
const MAX_CACHED = 256;

/** Memoizes by markdown string: rows rebind the same messages as they scroll. */
function cached<T>(compute: (markdown: string) => T) {
  const cache = new Map<string, T>();
  return (markdown: string): T => {
    let value = cache.get(markdown);
    if (value === undefined) {
      if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
      value = compute(markdown);
      cache.set(markdown, value);
    }
    return value;
  };
}

function androidFormulas(ranges: ReturnType<typeof markdownMathRanges>, offset: number) {
  return ranges.map(({ start, end, tex, display }) => ({
    start: start + offset,
    end: end + offset,
    tex,
    display,
  }));
}

const mathBlocks = createMarkdownBlockFold(
  (text) => ({ length: text.length, ranges: markdownMathRanges(text) }),
  (blocks) => {
    let offset = 0;
    const ranges = blocks.flatMap((block) => {
      const shifted = androidFormulas(block.ranges, offset);
      offset += block.length;
      return shifted;
    });
    return { ranges, offset };
  },
);

const formulaRangesJson = cached((text) => {
  const blocks = mathBlocks(text);
  const ranges = blocks
    ? [
        ...blocks.finished.ranges,
        ...androidFormulas(markdownMathRanges(blocks.tail), blocks.finished.offset),
      ]
    : androidFormulas(markdownMathRanges(text), 0);
  return ranges.length === 0 ? "" : JSON.stringify(ranges);
});

export function androidMathJson(markdown: string): string {
  return mayContainMath(markdown) ? formulaRangesJson(markdown) : "";
}

function closingBacktickRun(text: string, afterOpen: number, ticks: number): number {
  const delim = "`".repeat(ticks);
  let searchFrom = afterOpen;
  while (searchFrom < text.length) {
    const candidate = text.indexOf(delim, searchFrom);
    if (candidate < 0) return -1;
    if (
      (candidate === afterOpen || text[candidate - 1] !== "`") &&
      text[candidate + ticks] !== "`"
    ) {
      return candidate;
    }
    searchFrom = candidate + 1;
  }
  return -1;
}

// Start only at the beginning of a backtick run; matches multiline code spans including blockquote `>`.
const INLINE_CODE_SOURCE_CONTINUATION = /(?:\r\n|[\r\n])(?:[ \t]*>[ \t]?)*/g;

const multilineFileLinksByPattern = new Map<RegExp, (markdown: string) => string>();

/**
 * Rewrites multiline inline code spans containing file paths (e.g. paths wrapped across lines or
 * inside blockquotes) into explicit Markdown links so native renderers link them whole.
 * Fast-paths single-line or backtick-free strings with zero allocations.
 */
export function markdownWithMultilineFileLinks(
  markdown: string,
  windowsDrivePaths?: boolean,
): string {
  const fileLink = inlineCodeFileLinkRegexFor(windowsDrivePaths);
  let compute = multilineFileLinksByPattern.get(fileLink);
  if (compute === undefined) {
    compute = cached((text) => multilineFileLinks(text, fileLink).markdown);
    multilineFileLinksByPattern.set(fileLink, compute);
  }
  return compute(markdown);
}

/**
 * `closed` is whether the text is known to leave no code span or fence open. The scan pairs
 * backticks past blank lines, so text after an open one cannot be scanned apart from it.
 */
function multilineFileLinks(
  markdown: string,
  fileLink: RegExp,
): { readonly markdown: string; readonly closed: boolean } {
  if (!markdown.includes("`")) return { markdown, closed: true };
  // One line has no span to rewrite, so it is not scanned for open ones either.
  if (!markdown.includes("\n") && !markdown.includes("\r")) return { markdown, closed: false };
  let closed = true;
  // Track fenced code block byte ranges so multiline spans inside fenced code are never rewritten.
  const fencedRanges: Array<readonly [number, number]> = [];
  let fence: OpenFence | null = null;
  let fenceStart = 0;
  let offset = 0;
  while (offset <= markdown.length) {
    let lineEnd = offset;
    while (lineEnd < markdown.length && markdown[lineEnd] !== "\n" && markdown[lineEnd] !== "\r") {
      lineEnd += 1;
    }
    const line = markdown.slice(offset, lineEnd);
    if (fence !== null && fenceSurvives(line, fence) === null) {
      fencedRanges.push([fenceStart, offset]);
      fence = null;
    }
    const marker = fenceMarker(line, fence);
    if (fence !== null) {
      if (marker !== undefined) {
        fencedRanges.push([fenceStart, lineEnd]);
        fence = null;
      }
    } else if (marker !== undefined) {
      fence = marker;
      fenceStart = offset;
    }
    if (lineEnd >= markdown.length) break;
    offset =
      markdown[lineEnd] === "\r" && markdown[lineEnd + 1] === "\n" ? lineEnd + 2 : lineEnd + 1;
  }
  if (fence !== null) {
    fencedRanges.push([fenceStart, markdown.length]);
    closed = false;
  }

  const inFence = (index: number) =>
    fencedRanges.some(([start, end]) => index >= start && index < end);

  let out = "";
  let cursor = 0;
  let pos = 0;
  while (pos < markdown.length) {
    const tickStart = markdown.indexOf("`", pos);
    if (tickStart < 0) break;
    if (inFence(tickStart)) {
      const range = fencedRanges.find(([start, end]) => tickStart >= start && tickStart < end);
      pos = range ? range[1] : tickStart + 1;
      continue;
    }
    let ticks = 1;
    while (tickStart + ticks < markdown.length && markdown[tickStart + ticks] === "`") ticks += 1;
    const close = closingBacktickRun(markdown, tickStart + ticks, ticks);
    if (close < 0) {
      closed = false;
      pos = tickStart + ticks;
      continue;
    }
    const raw = markdown.slice(tickStart + ticks, close);
    const spanEnd = close + ticks;
    if (/[\r\n]/.test(raw) && !inFence(close)) {
      const code = raw.replace(INLINE_CODE_SOURCE_CONTINUATION, " ").trim();
      if (
        isInlineCodeFileLink(code, fileLink) &&
        parseMarkdownFileLink(code) !== null &&
        !/[<>]/.test(code)
      ) {
        const escaped = code.replace(/[\\[\]&|]/g, "\\$&");
        out += markdown.slice(cursor, tickStart);
        out += `[${escaped}](<${escaped}>)`;
        cursor = spanEnd;
      }
    }
    pos = spanEnd;
  }
  return { markdown: cursor === 0 ? markdown : out + markdown.slice(cursor), closed };
}

// The renderer asks for link targets immediately after preparing the streaming tail.
// Remember only unchanged input so a rewritten link still gets its normal second pass.
let unchangedProse: string | undefined;

function prepareProseFileLinks(text: string, windowsDrivePaths?: boolean): string {
  const linked = markdownWithProseFileLinks(text, windowsDrivePaths);
  // Link targets enable drive paths. Both C:\ and file:///C%3A/ need a colon before a slash.
  unchangedProse =
    text.length <= 64 * 1024 &&
    linked === text &&
    (windowsDrivePaths !== false || !/:[\\/]/.test(text))
      ? text
      : undefined;
  return linked;
}

/** Destinations and inline code spans the renderer links, as it will see their URLs. */
function linkTargets(prepared: string) {
  // Bare file paths in prose become links, so their destinations are found the way they are made.
  const linked = prepared === unchangedProse ? prepared : markdownWithProseFileLinks(prepared);
  return {
    hrefs: linked.includes("](") ? extractMarkdownLinkHrefs(linked) : [],
    codeSpans: prepared.includes("`")
      ? extractInlineCodeSpans(prepared).filter((span) =>
          isInlineCodeFileLink(span, INLINE_CODE_FILE_LINK_REGEX),
        )
      : [],
  };
}

// The document's destinations come before its code spans, whichever block holds them.
const foldLinkTargets = createMarkdownBlockFold(
  (block) => {
    const prepared = multilineFileLinks(block, INLINE_CODE_FILE_LINK_REGEX);
    return prepared.closed ? linkTargets(prepared.markdown) : null;
  },
  (blocks) => {
    const hrefs = new Set(blocks.flatMap((block) => block.hrefs));
    return { hrefs, urls: new Set([...hrefs, ...blocks.flatMap((block) => block.codeSpans)]) };
  },
);

/**
 * A reply's finished blocks keep their URLs, so while it streams each update scans only the
 * block still being written, and the set stays the same object until that block adds a URL.
 */
function linkUrls(markdown: string): ReadonlySet<string> {
  const blocks = foldLinkTargets(markdown);
  const tail = linkTargets(
    multilineFileLinks(blocks?.tail ?? markdown, INLINE_CODE_FILE_LINK_REGEX).markdown,
  );
  if (blocks === null) return new Set([...tail.hrefs, ...tail.codeSpans]);
  const { hrefs, urls } = blocks.finished;
  if (tail.hrefs.every((href) => hrefs.has(href)) && tail.codeSpans.every((span) => urls.has(span)))
    return urls;
  return new Set([...hrefs, ...tail.hrefs, ...urls, ...tail.codeSpans]);
}

/** The URLs of the document's markdown links, linked inline code spans and bare file paths. */
export const markdownLinkUrls = cached(linkUrls);

const MAX_CACHED_LINK_ENTRIES = 2048;
const fileLinksByColor = new Map<string, (markdown: string) => string>();

export function markdownAppLink(url: string, color: string, icon?: string): MarkdownLinkEntry {
  return {
    url,
    color,
    appLink: true,
    icon: icon ?? "context-chip-icons/app-window.png",
    ...(icon ? {} : { iconTint: color }),
  };
}

/** One `linksJson` entry, or "" when `url` is not a file link. */
function fileLinkEntryJson(url: string, fileColor: string): string {
  const href = normalizeMarkdownLinkDestination(url);
  const target =
    SCHEME.test(href) && !/^(?:file|sandbox):/i.test(href) ? null : parseMarkdownFileLink(href);
  if (target === null) return "";
  if (appLinkIcon(target.path)) return JSON.stringify(markdownAppLink(url, fileColor));
  const entry: MarkdownLinkEntry = {
    url,
    color: fileColor,
    icon: `file-icons/pierre_${resolveMarkdownFileIcon(target.path)}.png`,
    pill: markdownLinkPill(fileLinkLabel(target, new Map())),
  };
  return JSON.stringify(entry);
}

/**
 * The document's file links as pills of their file name and icon, like apps/mobile's
 * useEnrichedLinkVariants: the per-document `linksJson` of the native view. Source control host
 * links are style-wide variants (markdownStyle.ts), so they need nothing here.
 */
export function markdownLinksJson(markdown: string, fileColor: string): string {
  let compute = fileLinksByColor.get(fileColor);
  if (compute === undefined) {
    const entryByUrl = new Map<string, string>();
    const entryJson = (url: string) => {
      let entry = entryByUrl.get(url);
      if (entry === undefined) {
        if (entryByUrl.size >= MAX_CACHED_LINK_ENTRIES) entryByUrl.clear();
        entry = fileLinkEntryJson(url, fileColor);
        entryByUrl.set(url, entry);
      }
      return entry;
    };
    // A streaming reply's URLs are one set until its open block adds one.
    const jsonByUrls = new WeakMap<ReadonlySet<string>, string>();
    compute = cached((text) => {
      const urls = markdownLinkUrls(text);
      let json = jsonByUrls.get(urls);
      if (json === undefined) {
        const entries = Array.from(urls, entryJson).filter((entry) => entry !== "");
        json = entries.length === 0 ? "" : `[${entries.join(",")}]`;
        jsonByUrls.set(urls, json);
      }
      return json;
    });
    fileLinksByColor.set(fileColor, compute);
  }
  return compute(markdown);
}

export interface MarkdownImage {
  readonly url: string;
  readonly alt: string;
}

/** `line` is where the part starts in the document, which keys it. */
export type MarkdownPart =
  | { readonly kind: "markdown"; readonly line: number; readonly text: string }
  | {
      readonly kind: "image";
      readonly line: number;
      readonly slot?: number;
      readonly image: MarkdownImage;
    }
  | {
      readonly kind: "template";
      readonly line: number;
      readonly template: CodexArtifactTemplate;
    };

export function markdownCitationRange(
  parts: ReadonlyArray<MarkdownPart>,
  selected: number,
  rendered: (index: number) => string,
  start: number,
  end: number,
) {
  let text = "";
  let offset = 0;
  for (const [index, part] of parts.entries()) {
    if (part.kind !== "markdown") continue;
    const block = rendered(index);
    if (!block) continue;
    if (text) text += "\n";
    if (index === selected) offset = text.length;
    text += block;
  }
  return { text, start: offset + start, end: offset + end };
}

// A backtick fence's info string can't hold backticks, else the line is an inline code span.
const FENCE = /^ {0,3}((?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(?:(`{3,})(?=[^`]*$)|(~{3,}))/;
const CLOSING_FENCE = /^( *)(`{3,}|~{3,})[ \t]*$/;
const BLOCK_PREFIX = /^(?: {4,}|\t|[ \t]{0,3}(?:>|[-*+] |\d+[.)] |#{1,6}(?: |$)|\|))/;
const LINK_REF_DEF = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))/;
const HTML_IMG_OPEN = /<img\b/iy;
const HTML_TAG_OPEN = /<\/?[a-z][a-z0-9-]*(?=[\s/>])/iy;
const HTML_SCRIPT_OPEN =
  /^<(sup|sub)(?:[ \t\r\n]+[a-z_:][a-z0-9_.:-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[ \t\r\n]*>$/i;
const HTML_SCRIPT_CLOSE = /<\/(sup|sub)[ \t]*>/iy;
const HTML_SCRIPT_MAYBE = /<su[bp][\s/>]/i;
const HTML_ATTR = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

/** `indent` is the content column of the list item a fence opened in. */
interface OpenFence {
  readonly marker: string;
  readonly indent: number;
}

/** Tabs advance to the next multiple of four, as CommonMark measures indentation. */
function columnWidth(text: string): number {
  let column = 0;
  for (const char of text) column = char === "\t" ? column + 4 - (column % 4) : column + 1;
  return column;
}

/** A nonblank line left of a list fence's content column ends its list item, and the fence with it. */
function fenceSurvives(line: string, fence: OpenFence | null): OpenFence | null {
  if (fence === null || fence.indent === 0 || line.trim().length === 0) return fence;
  return columnWidth(/^[ \t]*/.exec(line)![0]) < fence.indent ? null : fence;
}

/** The fence `line` opens when none is open, or `fence` itself when `line` closes it. */
function fenceMarker(line: string, fence: OpenFence | null): OpenFence | undefined {
  if (fence === null) {
    const open = FENCE.exec(line);
    if (open === null) return undefined;
    const marker = open[2] ?? open[3]!;
    return { marker, indent: open[1] ? columnWidth(open[0].slice(0, -marker.length)) : 0 };
  }
  const close = CLOSING_FENCE.exec(line);
  return close !== null &&
    close[1]!.length <= fence.indent + 3 &&
    close[2]![0] === fence.marker[0] &&
    close[2]!.length >= fence.marker.length
    ? fence
    : undefined;
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function decodeHtmlAttr(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|amp|apos|gt|lt|nbsp|quot);/gi,
    (entity, dec: string | undefined, hex: string | undefined) => {
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
      }
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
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

/**
 * The HTML tag starting at `start`, through the `>` that closes it. A quoted attribute value
 * may hold `>`, and a quote only opens a value right after `=`: `alt=it's` is one bare value.
 */
function htmlTagAt(
  text: string,
  start: number,
  open: RegExp = HTML_TAG_OPEN,
  inBlockquote = false,
): string | null {
  open.lastIndex = start;
  if (!open.test(text)) return null;
  let quote: string | null = null;
  let afterEquals = false;
  for (let index = open.lastIndex; index < text.length; index += 1) {
    const ch = text[index]!;
    if (ch === "\n") {
      if (matchSticky(BLANK_LINE_AFTER_NL, text, index + 1) !== null) return null;
      if (quote === null) {
        if (inBlockquote) {
          index += matchSticky(BLOCKQUOTE_PREFIX, text, index + 1)?.[0].length ?? 0;
        }
        continue;
      }
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === ">") {
      return text.slice(start, index + 1);
    } else if (ch === "<") {
      return null;
    } else if ((ch === '"' || ch === "'") && afterEquals) {
      quote = ch;
    } else if (ch !== " " && ch !== "\t" && ch !== "\r") {
      afterEquals = ch === "=";
    }
  }
  return null;
}

const BLANK_LINE = /\n[ \t\r]*\n/;
const BLANK_LINE_AFTER_NL = /[ \t\r]*\n/y;
const BLOCKQUOTE_PREFIX = /(?: {0,3}>[ \t]?)+/y;
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>[ \t]?|(?:[-+*]|\d{1,9}[.)])[ \t]+))*[ \t]*/;
const LINK_LABEL = /\[((?:\\[\s\S]|[^[\]\\]){1,999})\]/y;
const ANGLE_DEST = /<(?:\\[^\r\n]|[^<>\\\r\n])*>/y;
const LINK_TITLE = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^()\\])*\)/y;
const REF_GAP = /[ \t]*(?:(?:\r?\n|\r)(?: {0,3}>[ \t]?)*[ \t]*)?/y;
const REF_NEXT_LINE = /[ \t]*(?:\r?\n|\r)(?: {0,3}>[ \t]?)*[ \t]*/y;
const HORIZ_SPACE_ONE = /[ \t]+/y;
const HORIZ_EOL = /[ \t]*(?=\r|\n|$)/y;

function matchSticky(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function refLinkLabelAt(
  text: string,
  open: number,
): { readonly label: string; readonly end: number } | null {
  const match = matchSticky(LINK_LABEL, text, open);
  if (match === null || !/\S/.test(match[1]!) || BLANK_LINE.test(match[1]!)) return null;
  return { label: match[1]!, end: open + match[0].length };
}

function refLinkTitleEnd(text: string, start: number): number | null {
  const title = matchSticky(LINK_TITLE, text, start);
  if (title === null || BLANK_LINE.test(title[0])) return null;
  const eol = matchSticky(HORIZ_EOL, text, start + title[0].length);
  return eol === null ? null : start + title[0].length + eol[0].length;
}

function refLinkDefinitionAt(
  text: string,
  lineStart: number,
  line: string,
): { readonly label: string; readonly end: number } | null {
  const open = lineStart + CONTAINER_PREFIX.exec(line)![0].length;
  if (text[open] !== "[" || text[open + 1] === "^") return null;
  const label = refLinkLabelAt(text, open);
  if (label === null || text[label.end] !== ":") return null;
  const pos = label.end + 1 + matchSticky(REF_GAP, text, label.end + 1)![0].length;
  const angle = text[pos] === "<" ? matchSticky(ANGLE_DEST, text, pos) : null;
  const destEnd =
    angle !== null ? pos + angle[0].length : bareMarkdownLinkDestinationEnd(text, pos);
  if (destEnd === null || destEnd === pos) return null;
  const eol = matchSticky(HORIZ_EOL, text, destEnd);
  if (eol === null) {
    const space = matchSticky(HORIZ_SPACE_ONE, text, destEnd);
    const titleEnd = space === null ? null : refLinkTitleEnd(text, destEnd + space[0].length);
    return titleEnd === null ? null : { label: label.label, end: titleEnd };
  }
  const next = matchSticky(REF_NEXT_LINE, text, destEnd);
  const titleEnd = next === null ? null : refLinkTitleEnd(text, destEnd + next[0].length);
  return { label: label.label, end: titleEnd ?? destEnd + eol[0].length };
}

function collectDefinedRefLabels(scan: string): ReadonlySet<string> {
  const labels = new Set<string>();
  let skipUntil = 0;
  let afterRefDef = false;
  const visit = (line: string, start: number, code: boolean, boundary?: "start" | "around") => {
    if (code) {
      afterRefDef = false;
      return;
    }
    if (skipUntil >= start + line.length) return;
    if (skipUntil <= start && (boundary === "start" || afterRefDef)) {
      const def = refLinkDefinitionAt(scan, start, line);
      if (def !== null) {
        labels.add(normalizeRefLabel(def.label));
        skipUntil = def.end;
        afterRefDef = true;
        return;
      }
    }
    afterRefDef = false;
  };
  visitMarkdownLines(scan, visit, true);
  return labels;
}

function htmlImgTagAt(text: string, start: number): string | null {
  return htmlTagAt(text, start, HTML_IMG_OPEN);
}

function parseHtmlImgTag(tag: string): MarkdownImage | null {
  let src: string | null = null;
  let alt = "";
  HTML_ATTR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_ATTR.exec(tag)) !== null) {
    const name = match[1]!.toLowerCase();
    const raw = match[2] ?? match[3] ?? match[4] ?? "";
    if (name === "src") src = decodeHtmlAttr(raw).trim();
    else if (name === "alt") alt = decodeHtmlAttr(raw);
  }
  return src ? { url: src, alt } : null;
}

function unescapeMarkdownText(value: string): string {
  return value.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
}

const WEB_DESTINATION = /^(?:https?:)?\/\//i;

function imageDestination(url: string): string {
  return WEB_DESTINATION.test(url) ? decodeMarkdownString(url) : url;
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

interface ParsedImageToken {
  readonly start: number;
  readonly end: number;
  readonly destStart: number;
  readonly destEnd: number;
  readonly angled: boolean;
  readonly image: MarkdownImage;
}

/** Parses one `![alt](dest "title")` or `![alt][ref]` starting at `start` (where `text[start] === '!'`). */
function parseMarkdownImageAt(
  text: string,
  start: number,
  definitions: ReadonlyMap<string, string>,
): ParsedImageToken | null {
  if (text[start] !== "!" || text[start + 1] !== "[") return null;
  if (isEscapedAt(text, start)) return null;

  // Parse alt text inside [...], handling escapes and balanced brackets.
  let pos = start + 2;
  let bracketDepth = 1;
  while (pos < text.length && bracketDepth > 0) {
    const ch = text[pos]!;
    if (ch === "\\" && pos + 1 < text.length) {
      pos += 2;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    pos += 1;
  }
  if (bracketDepth !== 0) return null;
  const altEnd = pos - 1;
  const alt = unescapeMarkdownText(text.slice(start + 2, altEnd));

  // Inline destination: ![alt](...)
  if (text[pos] === "(") {
    pos += 1;
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
    if (pos >= text.length) return null;

    let url = "";
    let destStart = pos;
    let destEnd = pos;
    let angled = false;
    if (text[pos] === "<") {
      angled = true;
      pos += 1;
      destStart = pos;
      while (pos < text.length && text[pos] !== ">" && text[pos] !== "\n" && text[pos] !== "\r") {
        if (text[pos] === "\\" && pos + 1 < text.length) {
          pos += 2;
          continue;
        }
        pos += 1;
      }
      if (text[pos] !== ">") return null;
      destEnd = pos;
      url = text.slice(destStart, destEnd).trim();
      pos += 1;
    } else {
      destStart = pos;
      let parenDepth = 0;
      while (pos < text.length) {
        const ch = text[pos]!;
        if (ch === "\\" && pos + 1 < text.length) {
          pos += 2;
          continue;
        }
        if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")") {
          if (parenDepth === 0) break;
          parenDepth -= 1;
        } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
          break;
        }
        pos += 1;
      }
      destEnd = pos;
      url = text.slice(destStart, destEnd);
    }

    if (url.length === 0) return null;
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;

    // Optional title: "..." or '...' or (...)
    if (pos < text.length && text[pos] !== ")") {
      const openQuote = text[pos]!;
      const closeQuote =
        openQuote === '"' ? '"' : openQuote === "'" ? "'" : openQuote === "(" ? ")" : null;
      if (closeQuote === null) return null;
      pos += 1;
      while (pos < text.length && text[pos] !== closeQuote) {
        if (text[pos] === "\\" && pos + 1 < text.length) {
          pos += 2;
          continue;
        }
        pos += 1;
      }
      if (text[pos] !== closeQuote) return null;
      pos += 1;
      while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
    }

    if (text[pos] !== ")") return null;
    return {
      start,
      end: pos + 1,
      destStart,
      destEnd,
      angled,
      image: { alt, url: imageDestination(url) },
    };
  }

  // Reference image: ![alt][ref] or ![alt][]
  if (definitions.size > 0 && text[pos] === "[") {
    const refStart = pos + 1;
    const refClose = text.indexOf("]", refStart);
    if (refClose >= refStart) {
      const refRaw = text.slice(refStart, refClose);
      const key = normalizeRefLabel(refRaw.length > 0 ? refRaw : alt);
      const resolved = definitions.get(key);
      if (resolved !== undefined) {
        return {
          start,
          end: refClose + 1,
          destStart: -1,
          destEnd: -1,
          angled: false,
          image: { alt, url: resolved },
        };
      }
    }
  }

  // Shortcut reference image: ![label]
  if (definitions.size > 0) {
    const resolved = definitions.get(normalizeRefLabel(alt));
    if (resolved !== undefined) {
      return {
        start,
        end: altEnd + 1,
        destStart: -1,
        destEnd: -1,
        angled: false,
        image: { alt, url: resolved },
      };
    }
  }

  return null;
}

/** Collects link reference definitions outside fenced code blocks. */
function collectReferenceDefinitions(lines: ReadonlyArray<string>): Map<string, string> {
  const definitions = new Map<string, string>();
  let fence: OpenFence | null = null;
  for (const line of lines) {
    fence = fenceSurvives(line, fence);
    const marker = fenceMarker(line, fence);
    if (fence !== null) {
      if (marker !== undefined) {
        fence = null;
      }
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    const match = LINK_REF_DEF.exec(line);
    if (match !== null) {
      const label = normalizeRefLabel(match[1]!);
      if (!definitions.has(label)) {
        definitions.set(label, imageDestination((match[2] ?? match[3]!).trim()));
      }
    }
  }
  return definitions;
}

interface LineImageToken {
  readonly start: number;
  readonly end: number;
  readonly image: MarkdownImage;
}

/**
 * Finds all non-code bare markdown & HTML `<img>` tokens on a single paragraph line,
 * skipping inline code spans and linked images (`[![alt](img)](href)`).
 */
function findLineImages(
  line: string,
  definitions: ReadonlyMap<string, string>,
): ReadonlyArray<LineImageToken> {
  const tokens: LineImageToken[] = [];
  let pos = 0;
  while (pos < line.length) {
    const ch = line[pos]!;
    // Skip inline code spans (`...`).
    if (ch === "`") {
      let ticks = 1;
      while (pos + ticks < line.length && line[pos + ticks] === "`") ticks += 1;
      const close = line.indexOf("`".repeat(ticks), pos + ticks);
      if (close >= 0) {
        pos = close + ticks;
        continue;
      }
      pos += ticks;
      continue;
    }
    // Skip linked images [![alt](img)](href): RN keeps linked images inline rather than block slots.
    if (ch === "[" && line[pos + 1] === "!" && line[pos + 2] === "[" && !isEscapedAt(line, pos)) {
      const inner = parseMarkdownImageAt(line, pos + 1, definitions);
      if (inner !== null && line[inner.end] === "]" && line[inner.end + 1] === "(") {
        const closeHref = line.indexOf(")", inner.end + 2);
        if (closeHref > inner.end + 1) {
          pos = closeHref + 1;
          continue;
        }
      }
    }
    if (ch === "!" && line[pos + 1] === "[") {
      const parsed = parseMarkdownImageAt(line, pos, definitions);
      if (parsed !== null) {
        tokens.push({ start: parsed.start, end: parsed.end, image: parsed.image });
        pos = parsed.end;
        continue;
      }
    }
    const tag = ch === "<" ? htmlImgTagAt(line, pos) : null;
    if (tag !== null) {
      const parsed = parseHtmlImgTag(tag);
      if (parsed !== null) {
        tokens.push({ start: pos, end: pos + tag.length, image: parsed });
      }
      pos += tag.length;
      continue;
    }
    pos += 1;
  }
  return tokens;
}

/** Splits trailing block images off a paragraph line, matching apps/mobile's `markdownWithImageParagraphs`. */
function splitParagraphLineImages(
  line: string,
  definitions: ReadonlyMap<string, string>,
): { readonly prefix: string; readonly images: ReadonlyArray<MarkdownImage> } | null {
  if (!line.includes("![") && !/<img\b/i.test(line)) return null;
  if (BLOCK_PREFIX.test(line)) return null;

  const tokens = findLineImages(line, definitions);
  if (tokens.length === 0) return null;

  // Ensure nothing non-whitespace (other than a trailing Markdown hard-break `\`) follows the last image.
  const tail = line.slice(tokens.at(-1)!.end);
  if (!/^[ \t]*\\?[ \t]*\r?$/.test(tail)) return null;

  // Walk backwards from the last image to collect all contiguous trailing images on the line.
  let firstTrailing = tokens.length - 1;
  while (firstTrailing > 0) {
    const between = line.slice(tokens[firstTrailing - 1]!.end, tokens[firstTrailing]!.start);
    if (!/^[ \t]*$/.test(between)) break;
    firstTrailing -= 1;
  }

  const prefix = line.slice(0, tokens[firstTrailing]!.start).trimEnd();
  return {
    prefix,
    images: tokens.slice(firstTrailing).map((token) => token.image),
  };
}

const mediaScanSource = cached((markdown) => {
  const scan = maskMultilineCodeSpans(markdown);
  if (!/!\[|<img\b/i.test(scan)) return scan;
  // A factorial followed by coefficient notation, n![x^n](f), looks like a Markdown image.
  // Hide image openers in formulas without shifting offsets into the original source.
  let masked = "";
  let cursor = 0;
  for (const { start, end } of markdownMathRanges(markdown)) {
    const formula = scan.slice(start, end);
    const hidden = formula.replace(/!(?=\[)|<(?=img\b)/gi, "x");
    if (hidden === formula) continue;
    masked += scan.slice(cursor, start) + hidden;
    cursor = end;
  }
  return cursor === 0 ? scan : masked + scan.slice(cursor);
});

export function markdownWithReadOnlyTasks(markdown: string): string {
  if (!/\[[ xX]\]/.test(markdown)) return markdown;
  let result = "";
  let cursor = 0;
  visitMarkdownLines(mediaScanSource(markdown), (line, start, code) => {
    if (code) return;
    const task = /^(?:[ \t>]*(?:[-+*]|\d{1,9}[.)])[ \t])+[ \t]*\[([ xX])\](?=\s|$)/.exec(line);
    if (!task) return;
    const end = start + task[0].length;
    result += markdown.slice(cursor, end - 3) + (task[1] === " " ? "☐" : "☑");
    cursor = end;
  });
  return result + markdown.slice(cursor);
}

/**
 * The document split around block & trailing images outside code, the ones apps/mobile draws
 * with its own image renderer (left aligned, at most 480 pt, tappable). One part when none.
 */
export const markdownParts = cached((markdown: string): ReadonlyArray<MarkdownPart> => {
  if (!markdown.includes("![") && !/<img\b/i.test(markdown)) {
    return [{ kind: "markdown", line: 0, text: markdown }];
  }
  const rawLines = markdown.split(/\r?\n/);
  const scan = mediaScanSource(markdown);
  const scanLines = scan === markdown ? rawLines : scan.split(/\r?\n/);
  const definitions = markdown.includes("]:")
    ? collectReferenceDefinitions(scanLines)
    : new Map<string, string>();
  // A list continuation can have just two spaces and no marker of its own.
  if (scan !== markdown) {
    visitMarkdownLines(scan, (_line, _start, _code, _boundary, containerLine) => {
      if (containerLine !== undefined && scanLines[containerLine] !== rawLines[containerLine]) {
        scanLines[containerLine] = "";
      }
    });
  }
  const parts: MarkdownPart[] = [];
  let lines: string[] = [];
  let start = 0;
  let fence: OpenFence | null = null;
  const flush = () => {
    const text = lines.join("\n");
    if (text.trim().length > 0) parts.push({ kind: "markdown", line: start, text });
    lines = [];
  };
  for (const [index, line] of rawLines.entries()) {
    if (lines.length === 0) start = index;
    fence = fenceSurvives(line, fence);
    const marker = fenceMarker(line, fence);
    if (fence !== null) {
      if (marker !== undefined) {
        fence = null;
      }
    } else if (marker !== undefined) {
      fence = marker;
    } else {
      const split = splitParagraphLineImages(scanLines[index]!, definitions);
      if (split !== null) {
        if (split.prefix.length > 0) {
          lines.push(line.slice(0, split.prefix.length));
        }
        flush();
        for (const [slot, image] of split.images.entries()) {
          parts.push({
            kind: "image",
            line: index,
            ...(slot > 0 ? { slot } : {}),
            image,
          });
        }
        continue;
      }
    }
    lines.push(line);
  }
  flush();
  return parts;
});

/** Collects Markdown link reference definitions outside fenced code blocks without pulling remark into Nitro. */
export function markdownReferenceDefinitions(markdown: string): string[] {
  if (!markdown.includes("]:")) return [];
  const definitions: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/u)) {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      if (fence === null) fence = marker;
      else if (
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        line.slice(fenceMatch[0].length).trim() === ""
      ) {
        fence = null;
      }
      continue;
    }
    if (fence !== null) continue;
    const stripped = line.replace(/^(?:[ \t]*>)+/u, "");
    if (/^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S+/u.test(stripped)) {
      definitions.push(stripped.trim());
    }
  }
  return definitions;
}

const TEMPLATE_DIRECTIVE = "::artifact-template{";

function templateSegments(source: string): ReadonlyArray<string | CodexArtifactTemplate> {
  if (!source.includes(TEMPLATE_DIRECTIVE)) return [source];
  return splitCodexArtifactTemplateMarkdown(source).map((segment) =>
    segment.kind === "markdown" ? segment.markdown : segment.template,
  );
}

// The split parses the whole text it is given, so a streaming reply parses only its open block.
const templateBlocks = createMarkdownBlockFold(templateSegments, (blocks) => blocks.flat());

function splitTemplates(
  part: Extract<MarkdownPart, { kind: "markdown" }>,
): ReadonlyArray<MarkdownPart> {
  if (!part.text.includes(TEMPLATE_DIRECTIVE)) return [part];
  const blocks = templateBlocks(part.text);
  const segments = blocks
    ? [...blocks.finished, ...templateSegments(blocks.tail)]
    : templateSegments(part.text);
  const parts: MarkdownPart[] = [];
  let line = part.line;
  let text = "";
  let afterTemplate = false;
  const flush = () => {
    // Text after a card starts on the next line: `line` keys the parts, so none may share one.
    const lineEnd = afterTemplate ? /^[ \t]*\r?\n/.exec(text)?.[0] : undefined;
    if (lineEnd !== undefined) {
      text = text.slice(lineEnd.length);
      line += 1;
    }
    afterTemplate = false;
    if (text.trim().length > 0) parts.push({ kind: "markdown", line, text });
    line += text.split("\n").length - 1;
    text = "";
  };
  for (const segment of segments) {
    if (typeof segment === "string") {
      text += segment;
      continue;
    }
    flush();
    parts.push({ kind: "template", line, template: segment });
    afterTemplate = true;
  }
  flush();
  return parts;
}

const templateParts = cached((markdown): ReadonlyArray<MarkdownPart> => {
  const whole = markdownParts(markdown);
  const parts = whole.flatMap((part) => (part.kind === "markdown" ? splitTemplates(part) : [part]));
  if (!parts.some((part) => part.kind === "template")) return whole;
  // Each piece renders as its own document, so it carries the reply's link definitions.
  const definitions = markdownReferenceDefinitions(markdown);
  if (definitions.length === 0) return parts;
  const prefix = `${definitions.join("\n")}\n\n`;
  return parts.map((part) =>
    part.kind === "markdown" && part.text.includes("[")
      ? { ...part, text: prefix + part.text }
      : part,
  );
});

/** `markdownParts` of an agent's text, also split around the templates Codex saved. */
export function markdownPartsWithTemplates(markdown: string): ReadonlyArray<MarkdownPart> {
  return markdown.includes(TEMPLATE_DIRECTIVE) ? templateParts(markdown) : markdownParts(markdown);
}

/**
 * Extracts inline markdown image destinations that remained inside a markdown text part
 * (e.g. inside bullet lists, blockquotes, tables, or mid-sentence prose), outside code blocks.
 */
export function extractInlineMarkdownImageUrls(markdown: string): ReadonlyArray<string> {
  if (!markdown.includes("![") && !/<img\b/i.test(markdown)) return [];
  const scan = mediaScanSource(markdown);
  const definitions = markdown.includes("]:")
    ? collectReferenceDefinitions(scan.split(/\r?\n/))
    : new Map<string, string>();
  const urls: string[] = [];
  const seen = new Set<string>();
  visitMarkdownLines(scan, (line, _start, code) => {
    if (code) return;
    for (const token of findLineImages(line, definitions)) {
      if (!seen.has(token.image.url)) {
        seen.add(token.image.url);
        urls.push(token.image.url);
      }
    }
  });
  return urls;
}

/** Keep pipes inside table cells and leave URL ampersands literal for the Android renderer. */
function mediaDestination(url: string): string {
  return url
    .replace(/[\r\n]/g, "")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/\|/g, "%7C");
}

function mediaMarkdown(alt: string, destination: string, kind: "image" | "link"): string {
  const escapedAlt = alt.replace(kind === "image" ? /[\\[\]&|]/g : /[\\[\]&|`*_~<>]/g, "\\$&");
  return `${kind === "image" ? "!" : ""}[${escapedAlt}](<${destination}>)`;
}

/**
 * Rewrites image destinations using `replacements`
 * (e.g. substituting local host paths in lists/tables/blockquotes with signed server asset URLs),
 * and turns every HTML `<img>` into a Markdown image, which the native renderer would show as text.
 */
export function rewriteInlineMarkdownImageUrls(
  markdown: string,
  replacements: ReadonlyMap<string, string>,
  videos?: ReadonlyMap<string, { readonly name: string; readonly destination: string }>,
): string {
  const hasHtmlImage = /<img\b/i.test(markdown);
  if (!hasHtmlImage && ((!videos?.size && replacements.size === 0) || !markdown.includes("!["))) {
    return markdown;
  }
  const scan = mediaScanSource(markdown);
  const definitions = markdown.includes("]:")
    ? collectReferenceDefinitions(scan.split(/\r?\n/))
    : new Map<string, string>();
  const rewriteLine = (line: string, source: string, inContainer: boolean) => {
    if (videos?.size) {
      // The same URL can also have a standalone player at the end of this line.
      const inline =
        inContainer && line !== source
          ? line
          : (splitParagraphLineImages(line, definitions)?.prefix ?? line);
      let linked = "";
      let startOfText = 0;
      for (const { start, end, image } of findLineImages(inline, definitions)) {
        const video = videos.get(image.url);
        if (video === undefined) continue;
        linked +=
          source.slice(startOfText, start) +
          mediaMarkdown(image.alt || video.name, video.destination, "link");
        startOfText = end;
      }
      return startOfText > 0 ? linked + source.slice(startOfText) : source;
    }

    let out = "";
    let cursor = 0;
    let pos = 0;
    while (pos < line.length) {
      const ch = line[pos]!;
      if (ch === "`") {
        let ticks = 1;
        while (pos + ticks < line.length && line[pos + ticks] === "`") ticks += 1;
        const close = line.indexOf("`".repeat(ticks), pos + ticks);
        if (close >= 0) {
          pos = close + ticks;
          continue;
        }
        pos += ticks;
        continue;
      }
      if (ch === "!" && line[pos + 1] === "[") {
        const parsed = parseMarkdownImageAt(line, pos, definitions);
        if (parsed !== null) {
          const replacement = replacements.get(parsed.image.url);
          if (replacement !== undefined) {
            if (parsed.destStart >= 0 && parsed.destEnd >= parsed.destStart) {
              out += source.slice(cursor, parsed.destStart);
              out += parsed.angled ? replacement : `<${replacement}>`;
              cursor = parsed.destEnd;
            } else {
              const escapedAlt = parsed.image.alt.replace(/[\\[\]]/g, "\\$&");
              out += source.slice(cursor, parsed.start);
              out += `![${escapedAlt}](<${replacement}>)`;
              cursor = parsed.end;
            }
          }
          pos = parsed.end;
          continue;
        }
      }
      const tag = ch === "<" ? htmlImgTagAt(line, pos) : null;
      if (tag !== null) {
        const parsed = parseHtmlImgTag(tag);
        if (parsed !== null) {
          out += source.slice(cursor, pos);
          const destination = mediaDestination(replacements.get(parsed.url) ?? parsed.url);
          out += mediaMarkdown(parsed.alt, destination, "image");
          cursor = pos + tag.length;
        }
        pos += tag.length;
        continue;
      }
      pos += 1;
    }
    if (cursor === 0) return source;
    return out + source.slice(cursor);
  };
  let out = "";
  let cursor = 0;
  visitMarkdownLines(scan, (line, start, code, _boundary, containerLine) => {
    if (code || (!line.includes("![") && !/<img\b/i.test(line))) return;
    const source = scan === markdown ? line : markdown.slice(start, start + line.length);
    const rewritten = rewriteLine(line, source, containerLine !== undefined);
    if (rewritten === source) return;
    out += markdown.slice(cursor, start) + rewritten;
    cursor = start + line.length;
  });
  const result = cursor === 0 ? markdown : out + markdown.slice(cursor);
  return videos?.size && (hasHtmlImage || replacements.size)
    ? rewriteInlineMarkdownImageUrls(result, replacements)
    : result;
}

const NO_REPLACEMENTS: ReadonlyMap<string, string> = new Map();

/** Native callbacks identify a link only by its rendered destination. */
export function inlineVideoLinks<T extends { readonly name: string }>(
  markdown: string,
  videos: ReadonlyMap<string, T>,
) {
  const targets = new Map<string, { href: string; video: T }>();
  const links = new Map<string, { name: string; destination: string }>();
  // A reference definition can supply both the video and a browser link with one URL.
  const references = markdown.includes("]:")
    ? new Set(collectReferenceDefinitions(markdown.split(/\r?\n/)).values())
    : null;
  const aliases: string[] = [];
  const rendered = decodeMarkdownString(markdown);
  for (const [href, video] of videos) {
    let encoded = mediaDestination(href);
    // A literal entity such as `\&amp;` must survive the native parser's second pass.
    if (WEB_DESTINATION.test(href) && decodeMarkdownString(encoded) !== encoded) {
      encoded = encoded.replace(/[\\&]/g, encodeURIComponent);
    }
    let destination = encoded;
    // A browser link can already use this spelling, including a literal %7C.
    const shared =
      encoded === href
        ? WEB_DESTINATION.test(href) &&
          (references?.has(href) || rendered.indexOf(href) !== rendered.lastIndexOf(href))
        : rendered.includes(encoded);
    if (shared || targets.has(encoded)) {
      let suffix = 0;
      do {
        destination = `${encoded}#t3-video-${suffix++}`;
      } while (rendered.includes(destination) || targets.has(destination));
    }
    if (destination !== href) aliases.push(destination);
    targets.set(destination, { href, video });
    links.set(href, { name: video.name, destination });
  }
  return {
    text: rewriteInlineMarkdownImageUrls(markdown, NO_REPLACEMENTS, links),
    targets,
    aliases,
  };
}

/** Every bare URL written as `<url>`, so md4c links it where web does, like apps/mobile. */
export const markdownWithNativeAutolinks = cached(wrapNativeAutolinks);

function scriptPairAt(
  text: string,
  lineStart: number,
  openEnd: number,
  tag: string,
  inBlockquote = false,
): { readonly text: string; readonly end: number } | null {
  const normalizedTag =
    inBlockquote && tag.includes("\n") ? tag.replace(/\n(?: {0,3}>[ \t]?)+/g, "\n") : tag;
  const open = HTML_SCRIPT_OPEN.exec(normalizedTag);
  if (open === null) return null;
  const closeStart = text.indexOf("<", openEnd);
  if (closeStart < 0) return null;
  HTML_SCRIPT_CLOSE.lastIndex = closeStart;
  const close = HTML_SCRIPT_CLOSE.exec(text);
  if (close === null || close[1]!.toLowerCase() !== open[1]!.toLowerCase()) return null;
  const value = text.slice(openEnd, closeStart);
  const textValue = scriptNumber(open[1]!, decodeMarkdownString(value));
  if (textValue === null) return null;
  const end = closeStart + close[0].length;
  if (value.includes("\n")) {
    // A soft break can surround a number, but a new block ends the inline pair.
    let crossesBlock = false;
    visitMarkdownLines(text.slice(lineStart, end), (_, offset, code, boundary) => {
      if (code || (offset > 0 && boundary)) crossesBlock = true;
    });
    if (crossesBlock) return null;
  }
  return { text: textValue, end };
}

function htmlScriptNumbers(markdown: string): {
  readonly markdown: string;
  readonly closed: boolean;
} {
  if (!HTML_SCRIPT_MAYBE.test(markdown)) {
    const hasComment = markdown.includes("<!--");
    return {
      markdown,
      closed:
        !hasComment ||
        (!/<!--(?![\s\S]*-->)/.test(markdown) &&
          !markdown.includes("```") &&
          !markdown.includes("~~~")),
    };
  }
  const scan = maskMultilineCodeSpans(markdown, true);
  const scanDestination = scan.includes("](") ? markdownLinkDestinationScanner(scan) : null;
  const isInlineDestinationAt = (index: number) =>
    scanDestination !== null && scan[index] === "(" && scanDestination(index) !== null;
  const hasRefDef = scan.includes("]:");
  let definedRefLabels: ReadonlySet<string> | null = null;
  let out = "";
  let cursor = 0;
  let inComment = false;
  let skipUntil = 0;
  let openBrackets = 0;
  let afterRefDef = false;
  const visit = (line: string, start: number, code: boolean, boundary?: "start" | "around") => {
    if (code) {
      inComment = false;
      openBrackets = 0;
      afterRefDef = false;
      return;
    }
    if (boundary === "start" || boundary === "around") {
      inComment = false;
      openBrackets = 0;
      if (boundary === "around") afterRefDef = false;
    }
    if (skipUntil >= start + line.length) return;
    let pos = skipUntil > start ? skipUntil - start : 0;
    if (inComment) {
      if (line.trim() === "") openBrackets = 0;
      const commentEnd = line.indexOf("-->", pos);
      if (commentEnd < 0) return;
      inComment = false;
      pos = commentEnd + 3;
      afterRefDef = false;
    }
    if (pos === 0 && hasRefDef && (boundary === "start" || afterRefDef)) {
      const def = refLinkDefinitionAt(scan, start, line);
      if (def !== null) {
        skipUntil = def.end;
        afterRefDef = true;
        openBrackets = 0;
        return;
      }
      afterRefDef = false;
    } else if (pos === 0) {
      afterRefDef = false;
    }
    if (pos === 0 && !line.includes("<") && !line.includes("[") && !line.includes("]")) {
      return;
    }
    const inBlockquote = /^[ \t]*>/.test(line);
    const source = scan === markdown ? line : markdown.slice(start, start + line.length);
    const initialLineCursor = cursor > start ? cursor - start : 0;
    let lineOut = "";
    let lineCursor = initialLineCursor;
    while (pos < line.length) {
      const ch = line[pos]!;
      if (ch === "`" && !isEscapedAt(line, pos)) {
        let ticks = 1;
        while (pos + ticks < line.length && line[pos + ticks] === "`") ticks += 1;
        const close = closingBacktickRun(line, pos + ticks, ticks);
        pos = close >= 0 ? close + ticks : pos + ticks;
        continue;
      }
      if (ch === "[" && !isEscapedAt(line, pos)) {
        if (hasRefDef) {
          const ref = refLinkLabelAt(scan, start + pos);
          if (ref !== null && HTML_SCRIPT_MAYBE.test(ref.label)) {
            definedRefLabels ??= collectDefinedRefLabels(scan);
            if (definedRefLabels.has(normalizeRefLabel(ref.label))) {
              const after = ref.end;
              const isInline = isInlineDestinationAt(after);
              let isFullRef = false;
              let collapsed = false;
              if (!isInline && scan[after] === "[") {
                if (scan[after + 1] === "]") {
                  collapsed = true;
                } else {
                  const full = refLinkLabelAt(scan, after);
                  if (
                    full !== null &&
                    !isInlineDestinationAt(full.end) &&
                    definedRefLabels.has(normalizeRefLabel(full.label))
                  ) {
                    isFullRef = true;
                  }
                }
              }
              if (!isInline && !isFullRef) {
                const skippedEnd = collapsed ? after + 2 : after;
                if (skippedEnd <= start + line.length) {
                  pos = skippedEnd - start;
                  continue;
                }
                skipUntil = skippedEnd;
                break;
              }
            }
          }
        }
        openBrackets += 1;
        pos += 1;
        continue;
      }
      if (ch === "]" && !isEscapedAt(line, pos) && openBrackets > 0) {
        openBrackets -= 1;
        const after = start + pos + 1;
        let skippedEnd = -1;
        if (scanDestination !== null && scan[after] === "(") {
          skippedEnd = scanDestination(after)?.end ?? -1;
        } else if (hasRefDef && scan[after] === "[") {
          const ref = refLinkLabelAt(scan, after);
          if (
            ref !== null &&
            !isInlineDestinationAt(ref.end) &&
            HTML_SCRIPT_MAYBE.test(ref.label)
          ) {
            definedRefLabels ??= collectDefinedRefLabels(scan);
            if (definedRefLabels.has(normalizeRefLabel(ref.label))) skippedEnd = ref.end;
          }
        }
        if (skippedEnd >= 0) {
          if (skippedEnd <= start + line.length) {
            pos = skippedEnd - start;
            continue;
          }
          skipUntil = skippedEnd;
          break;
        }
        pos += 1;
        continue;
      }
      if (ch === "<" && !isEscapedAt(line, pos)) {
        if (line.startsWith("<!--", pos)) {
          const commentEnd = line.indexOf("-->", pos + 2);
          if (commentEnd < 0) {
            inComment = true;
            break;
          }
          pos = commentEnd + 3;
          continue;
        }
        const tag = htmlTagAt(scan, start + pos, HTML_TAG_OPEN, inBlockquote);
        if (tag !== null) {
          const tagEnd = start + pos + tag.length;
          const pair = scriptPairAt(scan, start, tagEnd, tag, inBlockquote);
          const end = pair?.end ?? tagEnd;
          if (end <= start + line.length) {
            if (pair !== null) {
              lineOut += source.slice(lineCursor, pos) + pair.text;
              lineCursor = end - start;
            }
            pos = end - start;
            continue;
          }
          if (pair !== null) {
            out +=
              markdown.slice(cursor, start + initialLineCursor) +
              lineOut +
              source.slice(lineCursor, pos) +
              pair.text;
            cursor = pair.end;
            skipUntil = pair.end;
            lineCursor = initialLineCursor;
            break;
          }
          skipUntil = tagEnd;
          break;
        }
      }
      pos += 1;
    }
    if (lineCursor > initialLineCursor) {
      out += markdown.slice(cursor, start + initialLineCursor) + lineOut + source.slice(lineCursor);
      cursor = start + line.length;
    }
  };
  const openBlock = visitMarkdownLines(scan, visit, true);
  return {
    markdown: cursor === 0 ? markdown : out + markdown.slice(cursor),
    closed: !inComment && !openBlock,
  };
}

/** Numeric `<sup>`/`<sub>` pairs outside code as Unicode script digits, matching apps/mobile. */
export const markdownWithHtmlScriptNumbers = cached(
  (markdown: string): string => htmlScriptNumbers(markdown).markdown,
);

/** The document with its inline HTML `<img>` tags as Markdown images. */
export const markdownWithHtmlImages = cached((markdown: string): string =>
  rewriteInlineMarkdownImageUrls(markdown, NO_REPLACEMENTS),
);

const HTML_IMAGE = /<img\b/i;

/** For the iOS renderer, whose md4c reads display math only inside a paragraph. */
export const markdownWithWholeMath = cached((text) => markdownWithWholeDisplayMath(text, true));

function plainText(node: MarkdownNode): string {
  if ("children" in node) return node.children.map(plainText).join("");
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  return node.type === "break" ? " " : "value" in node ? node.value : "";
}

function holdsImage(node: MarkdownNode): boolean {
  return (
    node.type === "image" ||
    node.type === "imageReference" ||
    ("children" in node && node.children.some(holdsImage))
  );
}

/** A block's converted HTML as Android's line-based renderer reads it: a link is one flat, literal line. */
function markdownForAndroid(markdown: string, definitions: string, block: string): string {
  // Formulas stand aside, so flattening a link cannot read `$a*b*c$` as emphasis.
  // A label's brackets, which the conversion escaped as `\[1\]`, are none.
  const formulas = markdownMathRanges(markdown).filter(({ source }) => block.includes(source));
  // The marker is a character the text does not hold, also not as an entity the parser decodes.
  const text = decodeMarkdownString(markdown);
  let code = 0xe000;
  while (text.includes(String.fromCharCode(code))) code += 1;
  const marker = String.fromCharCode(code);
  const source = applyMarkdownEdits(
    markdown,
    formulas.map(({ start, end }, index) => ({
      start,
      end,
      content: `${marker}${index}${marker}`,
    })),
  );
  const edits: MarkdownEdit[] = [];
  const visit = (node: MarkdownNode) => {
    const start = node.position?.start.offset ?? 0;
    const end = node.position?.end.offset ?? 0;
    if (node.type === "image") {
      edits.push({ start, end, content: source.slice(start, end).replace(/\\&/g, "&") });
    } else if (node.type === "link" && source[start] === "[") {
      // An image whose definition is in another part of the reply stays as written.
      const isUnresolvedImage = (child: MarkdownNode) =>
        child.type === "text" &&
        /!\[[^\]]*\]/.test(
          source.slice(child.position?.start.offset ?? 0, child.position?.end.offset ?? 0),
        );
      if (node.children.some(isUnresolvedImage)) return;
      const words = plainText(node).replace(/\s+/g, " ").trim();
      // An image without a name leaves the address, and a link with nothing in it goes.
      // The renderer takes a bare "[" in a label, and `\[1\]` would be a formula.
      const label = (words || (holdsImage(node) ? node.url : "")).replace(
        /[\\\]`|]|!(?=\[)/g,
        "\\$&",
      );
      // The parsed label ends before the indent or quote marker of a "]" on its own line.
      const labelEnd = node.children.at(-1)?.position?.end.offset ?? start + 1;
      const destination = source.slice(source.indexOf("](", labelEnd), end);
      const content = label && `[${label}${destination.replace(/\\&|&amp;/g, "&")}`;
      edits.push({ start, end, content });
    } else if ("children" in node) node.children.forEach(visit);
  };
  // Only an image needs them: with `[1]` defined, `[[1]](address)` would be no link.
  visit(parseMarkdownSource(source.includes("![") ? source + definitions : source));
  return applyMarkdownEdits(source, edits).replace(
    new RegExp(`${marker}(\\d+)${marker}`, "g"),
    (_, index) => formulas[index]!.source,
  );
}

/** One block's HTML as Markdown. It is read with the reply's definitions, or `[a<b>b</b>]` would lose its address. */
function blockWithHtml(markdown: string, definitions: string, nativeAutolinks: boolean): string {
  const convert = (block: string) => {
    const read = block.includes("[") ? markdownWithHtml(block + definitions) : "";
    return read && read.endsWith(definitions)
      ? read.slice(0, read.length - definitions.length)
      : markdownWithHtml(block);
  };
  if (nativeAutolinks) return convert(markdown);
  if (!markdownHasHtml(markdown)) return markdown;
  const edits = parseMarkdownSource(markdown).children.flatMap((node): MarkdownEdit[] => {
    const start = node.position!.start.offset! - node.position!.start.column + 1;
    const end = node.position!.end.offset!;
    const block = splitLeadingBom(markdown)[1].slice(start, end);
    const converted = convert(block);
    return converted === block
      ? []
      : [{ start, end, content: markdownForAndroid(converted, definitions, block) }];
  });
  return applyMarkdownEdits(markdown, edits);
}

const blockConverters = [false, true].map((nativeAutolinks) =>
  cached((definitions) => cached((block) => blockWithHtml(block, definitions, nativeAutolinks))),
);

/** Only the names: a definition is needed to read a block, never written into it. */
const blockDefinitions = cached((block) => {
  let definitions = "";
  const visit = (node: MarkdownNode) => {
    if (node.type === "definition") definitions += `\n\n[${node.identifier}]: x`;
    else if ("children" in node) node.children.forEach(visit);
  };
  if (block.includes("]:")) visit(parseMarkdownSource(markdownWithHtml(block)));
  return definitions;
});

/** Cut where a block starts, so while a reply streams only the block being written is parsed. */
function topLevelBlocks(markdown: string): string[] {
  // Formulas and these tags run past the blank lines a cut is made at.
  if (/\$\$|\\\[|<(?:\?|!(?!--)|pre|script|style|textarea)/i.test(markdown)) return [markdown];
  const blocks: string[] = [];
  let from = 0;
  let previousEnd = 0;
  const visit = (line: string, start: number, code: boolean) => {
    const afterBlank = start > previousEnd + 1 && !markdown.slice(previousEnd, start).trim();
    if (!code && afterBlank && !/^(?:\s|[-*+](?:\s|$)|\d+[.)])/.test(line)) {
      blocks.push(markdown.slice(from, start));
      from = start;
    }
    previousEnd = start + line.length;
  };
  visitMarkdownLines(markdown, visit, true);
  return [...blocks, markdown.slice(from)];
}

function markdownWithNativeHtml(text: string, nativeAutolinks: boolean): string {
  if (!text.includes("<")) return text;
  const blocks = topLevelBlocks(text);
  const convert = blockConverters[Number(nativeAutolinks)]!(blocks.map(blockDefinitions).join(""));
  const markdown = blocks.map((block) => (block.includes("<") ? convert(block) : block)).join("");
  // remark leaves an `<img>` whose attribute holds a table's `|` as text.
  return HTML_IMAGE.test(markdown) ? markdownWithHtmlImages(markdown) : markdown;
}

export function markdownWithoutFileLinks(text: string, nativeAutolinks: boolean) {
  const markdown = markdownWithNativeHtml(markdownWithHtmlScriptNumbers(text), nativeAutolinks);
  return nativeAutolinks ? markdownWithNativeAutolinks(markdown) : markdown;
}

function streamedPreparedMarkdown(nativeAutolinks: boolean, windowsDrivePaths?: boolean) {
  const fileLink = inlineCodeFileLinkRegexFor(windowsDrivePaths);
  // The fold leaves a reply with block HTML whole, so the tags a block holds are inline.
  const prepared = (block: string) => {
    const scripted = htmlScriptNumbers(block);
    const html = markdownWithNativeHtml(scripted.markdown, nativeAutolinks);
    const linked = multilineFileLinks(nativeAutolinks ? wrapNativeAutolinks(html) : html, fileLink);
    return {
      markdown: prepareProseFileLinks(linked.markdown, windowsDrivePaths),
      closed: scripted.closed && linked.closed,
    };
  };
  const fold = createMarkdownBlockFold(
    // An `<img>` is rewritten with the link definitions of the whole document.
    (source) => {
      if (HTML_IMAGE.test(source)) return null;
      const { markdown, closed } = prepared(source);
      return closed ? { source, markdown } : null;
    },
    (blocks) => {
      // A block that ends inside an HTML tag, which a later block's URL may be an attribute of.
      let opensTag = false;
      for (const { source } of blocks) {
        if (opensTag && mayShareUnfinishedHtmlTag.later(source)) return null;
        opensTag ||= mayShareUnfinishedHtmlTag.earlier(source);
      }
      return { opensTag, markdown: blocks.map((block) => block.markdown).join("") };
    },
  );
  return cached((text: string): string => {
    const blocks = fold(text);
    if (
      blocks === null ||
      HTML_IMAGE.test(blocks.tail) ||
      (blocks.finished.opensTag && mayShareUnfinishedHtmlTag.later(blocks.tail))
    ) {
      return prepareProseFileLinks(
        markdownWithMultilineFileLinks(
          markdownWithoutFileLinks(text, nativeAutolinks),
          windowsDrivePaths,
        ),
        windowsDrivePaths,
      );
    }
    return blocks.finished.markdown + prepared(blocks.tail).markdown;
  });
}

const preparedByOptions = new Map<string, (text: string) => string>();

/**
 * The Markdown the native view is given: HTML as the Markdown it stands for, multiline and bare file
 * paths as links, and bare URLs as `<url>` where the renderer parses with md4c (`nativeAutolinks`). A
 * reply's finished blocks are prepared once, so while it streams each update prepares only the
 * block still being written.
 */
export function preparedMarkdown(
  text: string,
  nativeAutolinks: boolean,
  windowsDrivePaths?: boolean,
): string {
  const key = `${nativeAutolinks}:${windowsDrivePaths !== false}`;
  let prepare = preparedByOptions.get(key);
  if (prepare === undefined) {
    prepare = streamedPreparedMarkdown(nativeAutolinks, windowsDrivePaths);
    preparedByOptions.set(key, prepare);
  }
  return prepare(text);
}
