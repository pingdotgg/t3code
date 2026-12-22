import { fileLinkLabel } from "@t3tools/shared/fileLinks";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import {
  decodeMarkdownString,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  INLINE_CODE_FILE_LINK_REGEX,
  inlineCodeFileLinkRegexFor,
  isInlineCodeFileLink,
  maskMultilineCodeSpans,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
  visitMarkdownLines,
} from "@t3tools/shared/markdownLinks";
import {
  markdownWithNativeAutolinks as wrapNativeAutolinks,
  mayShareUnfinishedHtmlTag,
} from "@t3tools/shared/markdownNativeAutolinks";
import { createMarkdownBlockFold } from "@t3tools/shared/markdownStreamBlocks";

// apps/mobile's useEnrichedLinkVariants pill geometry.
const PILL = { radius: 6, paddingHorizontal: 5, paddingVertical: 2 };

/**
 * One entry of the native view's `linksJson`. `icon` is a path in the module's bundled `icons`
 * folder. With a `pill` the link is one unbreakable box showing `label`; without, it keeps its
 * own text behind the icon and wraps.
 */
export interface MarkdownLinkEntry {
  readonly url: string;
  /** An ICU regex over the link's URL, which the iOS view prefers to `url`. */
  readonly pattern?: string;
  readonly color: string;
  readonly fontFamily?: string;
  readonly icon?: string;
  readonly iconTint?: string;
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
    const delim = "`".repeat(ticks);
    let searchFrom = tickStart + ticks;
    let close = -1;
    while (searchFrom < markdown.length) {
      const candidate = markdown.indexOf(delim, searchFrom);
      if (candidate < 0) break;
      const beforeOk = candidate === tickStart + ticks || markdown[candidate - 1] !== "`";
      const afterOk = markdown[candidate + ticks] !== "`";
      if (beforeOk && afterOk) {
        close = candidate;
        break;
      }
      searchFrom = candidate + 1;
    }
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

/** Destinations and inline code spans the renderer links, as it will see their URLs. */
function linkTargets(prepared: string) {
  return {
    hrefs: prepared.includes("](") ? extractMarkdownLinkHrefs(prepared) : [],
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

/** The URLs of the document's markdown links and linked inline code spans. */
export const markdownLinkUrls = cached(linkUrls);

const MAX_CACHED_LINK_ENTRIES = 2048;
const fileLinksByColor = new Map<string, (markdown: string) => string>();

/** One `linksJson` entry, or "" when `url` is not a file link. */
function fileLinkEntryJson(url: string, fileColor: string): string {
  const href = normalizeMarkdownLinkDestination(url);
  const target =
    SCHEME.test(href) && !/^(?:file|sandbox):/i.test(href) ? null : parseMarkdownFileLink(href);
  if (target === null) return "";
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
    if (part.kind === "image") continue;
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
const HTML_IMG_OPEN = /<img(?=[\s/>])/iy;
const HTML_IMG_ATTR_UNQUOTED = /[^\s>]+/y;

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
 * The `<img>` tag starting at `start`, through the `>` that closes it. A quoted attribute value
 * may hold `>`, and a quote only opens a value right after `=`: `alt=it's` is one bare value.
 */
function htmlImgTagAt(text: string, start: number, failedStarts?: Set<number>): string | null {
  if (failedStarts?.has(start)) return null;
  HTML_IMG_OPEN.lastIndex = start;
  if (!HTML_IMG_OPEN.test(text)) return null;
  const scanFrom = HTML_IMG_OPEN.lastIndex;
  let quote: string | null = null;
  let afterEquals = false;
  for (let index = scanFrom; index < text.length; index += 1) {
    const ch = text[index]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === ">") {
      return text.slice(start, index + 1);
    } else if ((ch === '"' || ch === "'") && afterEquals) {
      quote = ch;
    } else {
      if (ch === "<" && failedStarts?.has(index)) break;
      if (ch !== " " && ch !== "\t") afterEquals = ch === "=";
    }
  }
  if (failedStarts !== undefined) {
    failedStarts.add(start);
    quote = null;
    afterEquals = false;
    for (let index = scanFrom; index < text.length; index += 1) {
      const ch = text[index]!;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if ((ch === '"' || ch === "'") && afterEquals) {
        quote = ch;
      } else {
        if (ch === "<") {
          if (failedStarts.has(index)) break;
          failedStarts.add(index);
        }
        if (ch !== " " && ch !== "\t") afterEquals = ch === "=";
      }
    }
  }
  return null;
}

function parseHtmlImgTag(tag: string, quoteDepth = 0): MarkdownImage | null {
  let src: string | null = null;
  let alt = "";
  visitHtmlTagAttrs(
    tag,
    quoteDepth,
    (name, raw) => {
      if (raw === null) return;
      if (name === "src") src = decodeHtmlAttr(raw).trim();
      else if (name === "alt") alt = decodeHtmlAttr(raw);
    },
    true,
  );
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

function skipInlineLinkWs(text: string, from: number, multilineQuoteDepth?: number): number {
  let cur = from;
  for (;;) {
    while (cur < text.length && (text[cur] === " " || text[cur] === "\t")) cur += 1;
    if (multilineQuoteDepth === undefined || (text[cur] !== "\n" && text[cur] !== "\r")) return cur;
    cur = advanceMultilineTagLine(text, cur, multilineQuoteDepth);
    if (cur < 0) return -1;
  }
}

interface InlineLinkTailModeCache {
  readonly matchingClose: Map<number, number>;
  bareOpenParen: number;
  bareStart: number;
  bareEnd: number;
  bareAfterEnd: number;
  angledStart: number;
  angledEnd: number;
  angledLastNonWs: number;
  angledAfterEnd: number;
}

type InlineLinkTailCache = Map<number, InlineLinkTailModeCache>;

function createInlineLinkTailCache(): InlineLinkTailCache {
  return new Map();
}

function parseInlineLinkPostDest(
  text: string,
  afterDest: number,
  multilineQuoteDepth: number | undefined,
): number {
  let pos = skipInlineLinkWs(text, afterDest, multilineQuoteDepth);
  if (pos < 0) return -1;

  // Optional title: "..." or '...' or (...)
  if (pos < text.length && text[pos] !== ")") {
    if (pos === afterDest) return -1;
    const openQuote = text[pos]!;
    const closeQuote =
      openQuote === '"' ? '"' : openQuote === "'" ? "'" : openQuote === "(" ? ")" : null;
    if (closeQuote === null) return -1;
    pos += 1;
    while (pos < text.length && text[pos] !== closeQuote) {
      if (text[pos] === "\\" && pos + 1 < text.length) {
        pos += 2;
        continue;
      }
      if (openQuote === "(" && text[pos] === "(") return -1;
      if (text[pos] === "\n" || text[pos] === "\r") {
        if (multilineQuoteDepth === undefined) return -1;
        pos = advanceMultilineTagLine(text, pos, multilineQuoteDepth);
        if (pos < 0) return -1;
        continue;
      }
      pos += 1;
    }
    if (text[pos] !== closeQuote) return -1;
    pos += 1;
    pos = skipInlineLinkWs(text, pos, multilineQuoteDepth);
    if (pos < 0) return -1;
  }

  return text[pos] === ")" ? pos + 1 : -1;
}

function parseInlineLinkTail(
  text: string,
  openParen: number,
  multilineQuoteDepth?: number,
  cache?: InlineLinkTailCache,
): {
  readonly end: number;
  readonly destStart: number;
  readonly destEnd: number;
  readonly angled: boolean;
  readonly url: string;
} | null {
  let pos = skipInlineLinkWs(text, openParen + 1, multilineQuoteDepth);
  if (pos < 0 || pos >= text.length) return null;
  const mode = multilineQuoteDepth ?? -1;
  let entry = cache?.get(mode);
  const ensureEntry = (): InlineLinkTailModeCache | undefined => {
    if (cache === undefined) return undefined;
    if (entry === undefined) {
      entry = {
        matchingClose: new Map(),
        bareOpenParen: -1,
        bareStart: -1,
        bareEnd: -1,
        bareAfterEnd: -1,
        angledStart: -1,
        angledEnd: -1,
        angledLastNonWs: -1,
        angledAfterEnd: -1,
      };
      cache.set(mode, entry);
    }
    return entry;
  };

  if (text[pos] === "<") {
    const destStart = pos + 1;
    if (entry !== undefined && destStart >= entry.angledStart && destStart <= entry.angledEnd) {
      if (entry.angledAfterEnd < 0 || destStart > entry.angledLastNonWs) return null;
      const url = text.slice(destStart, entry.angledEnd).trim();
      return url.length > 0
        ? {
            end: entry.angledAfterEnd,
            destStart,
            destEnd: entry.angledEnd,
            angled: true,
            url,
          }
        : null;
    }
    let lastNonWs = -1;
    pos = destStart;
    while (pos < text.length && text[pos] !== ">" && text[pos] !== "\n" && text[pos] !== "\r") {
      const ch = text[pos]!;
      if (ch === "\\" && pos + 1 < text.length) {
        lastNonWs = pos + 1;
        pos += 2;
        continue;
      }
      if (ch !== " " && ch !== "\t" && !/\s/.test(ch)) lastNonWs = pos;
      pos += 1;
    }
    const destEnd = pos;
    const afterEnd =
      text[destEnd] === ">" ? parseInlineLinkPostDest(text, destEnd + 1, multilineQuoteDepth) : -1;
    const cached = ensureEntry();
    if (cached !== undefined) {
      cached.angledStart = destStart;
      cached.angledEnd = destEnd;
      cached.angledLastNonWs = lastNonWs;
      cached.angledAfterEnd = afterEnd;
    }
    if (afterEnd < 0 || lastNonWs < destStart) return null;
    const url = text.slice(destStart, destEnd).trim();
    return url.length > 0 ? { end: afterEnd, destStart, destEnd, angled: true, url } : null;
  }

  const destStart = pos;
  if (
    entry !== undefined &&
    destStart >= entry.bareStart &&
    destStart < entry.bareEnd &&
    (openParen === entry.bareOpenParen ||
      (openParen >= entry.bareStart && text[openParen - 1] !== "\\"))
  ) {
    const matched = entry.matchingClose.get(openParen);
    if (matched !== undefined) {
      return matched > destStart
        ? {
            end: matched + 1,
            destStart,
            destEnd: matched,
            angled: false,
            url: text.slice(destStart, matched),
          }
        : null;
    }
    if (entry.bareAfterEnd < 0) return null;
    return {
      end: entry.bareAfterEnd,
      destStart,
      destEnd: entry.bareEnd,
      angled: false,
      url: text.slice(destStart, entry.bareEnd),
    };
  }

  const cached = ensureEntry();
  const matchingClose = cached ? cached.matchingClose : null;
  matchingClose?.clear();
  const stack: number[] = [openParen];
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === "\\" && pos + 1 < text.length) {
      pos += 2;
      continue;
    }
    if (ch === "(") {
      stack.push(pos);
    } else if (ch === ")") {
      const open = stack.pop()!;
      matchingClose?.set(open, pos);
      if (stack.length === 0) break;
    } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      break;
    }
    pos += 1;
  }
  const destEnd = pos;
  const afterEnd =
    destEnd > destStart ? parseInlineLinkPostDest(text, destEnd, multilineQuoteDepth) : -1;
  if (cached !== undefined) {
    cached.bareOpenParen = openParen;
    cached.bareStart = destStart;
    cached.bareEnd = destEnd;
    cached.bareAfterEnd = afterEnd;
  }
  if (afterEnd < 0) return null;
  return {
    end: afterEnd,
    destStart,
    destEnd,
    angled: false,
    url: text.slice(destStart, destEnd),
  };
}

interface ImageBracketModeCache {
  readonly matchingClose: Map<number, number>;
  runStart: number;
  runEnd: number;
}

type ImageBracketCache = Map<number, ImageBracketModeCache>;

function createImageBracketCache(): ImageBracketCache {
  return new Map();
}

function findMatchingImageBracket(
  text: string,
  openBracket: number,
  multilineQuoteDepth: number | undefined,
  cache?: ImageBracketCache,
): number {
  const mode = multilineQuoteDepth ?? -1;
  let entry = cache?.get(mode);
  if (entry !== undefined && openBracket >= entry.runStart && openBracket < entry.runEnd) {
    return entry.matchingClose.get(openBracket) ?? -1;
  }
  if (cache !== undefined && entry === undefined) {
    entry = { matchingClose: new Map(), runStart: -1, runEnd: -1 };
    cache.set(mode, entry);
  }
  const matchingClose = entry ? entry.matchingClose : null;
  matchingClose?.clear();
  const stack: number[] = [openBracket];
  let pos = openBracket + 1;
  while (pos < text.length && stack.length > 0) {
    const ch = text[pos]!;
    if (ch === "\\" && pos + 1 < text.length) {
      pos += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (multilineQuoteDepth === undefined) break;
      const next = advanceMultilineTagLine(text, pos, multilineQuoteDepth);
      if (next < 0) break;
      pos = next;
      continue;
    }
    if (ch === "[") {
      stack.push(pos);
    } else if (ch === "]") {
      const open = stack.pop()!;
      matchingClose?.set(open, pos);
      if (stack.length === 0) {
        if (entry !== undefined) {
          entry.runStart = openBracket;
          entry.runEnd = pos + 1;
        }
        return pos;
      }
    }
    pos += 1;
  }
  if (entry !== undefined) {
    entry.runStart = openBracket;
    entry.runEnd = pos;
  }
  return -1;
}

/** Parses one `![alt](dest "title")` or `![alt][ref]` starting at `start` (where `text[start] === '!'`). */
function parseMarkdownImageAt(
  text: string,
  start: number,
  definitions: ReadonlyMap<string, string>,
  multilineQuoteDepth?: number,
  bracketCache?: ImageBracketCache,
  linkTailCache?: InlineLinkTailCache,
): ParsedImageToken | null {
  if (text[start] !== "!" || text[start + 1] !== "[") return null;
  if (isEscapedAt(text, start)) return null;

  const altEnd = findMatchingImageBracket(text, start + 1, multilineQuoteDepth, bracketCache);
  if (altEnd < 0) return null;
  const pos = altEnd + 1;

  // Inline destination: ![alt](...)
  if (text[pos] === "(") {
    const tail = parseInlineLinkTail(text, pos, multilineQuoteDepth, linkTailCache);
    if (tail === null) return null;
    return {
      start,
      end: tail.end,
      destStart: tail.destStart,
      destEnd: tail.destEnd,
      angled: tail.angled,
      image: {
        alt: unescapeMarkdownText(text.slice(start + 2, altEnd)),
        url: imageDestination(tail.url),
      },
    };
  }

  if (definitions.size === 0) return null;

  // Reference image: ![alt][ref] or ![alt][]
  if (text[pos] === "[") {
    const refStart = pos + 1;
    let refPos = refStart;
    while (refPos < text.length && text[refPos] !== "]") {
      if (text[refPos] === "\\" && refPos + 1 < text.length) {
        refPos += 2;
        continue;
      }
      if (text[refPos] === "[") {
        refPos = -1;
        break;
      }
      if (text[refPos] === "\n" || text[refPos] === "\r") {
        if (multilineQuoteDepth === undefined) {
          refPos = -1;
          break;
        }
        refPos = advanceMultilineTagLine(text, refPos, multilineQuoteDepth);
        if (refPos < 0) break;
        continue;
      }
      refPos += 1;
    }
    if (refPos >= refStart && text[refPos] === "]") {
      const refRaw = text.slice(refStart, refPos);
      if (refRaw.length > 0) {
        const resolved = definitions.get(normalizeRefLabel(refRaw));
        if (resolved !== undefined) {
          return {
            start,
            end: refPos + 1,
            destStart: -1,
            destEnd: -1,
            angled: false,
            image: {
              alt: unescapeMarkdownText(text.slice(start + 2, altEnd)),
              url: resolved,
            },
          };
        }
        return null;
      }
      const alt = unescapeMarkdownText(text.slice(start + 2, altEnd));
      const resolved = definitions.get(normalizeRefLabel(alt));
      if (resolved !== undefined) {
        return {
          start,
          end: refPos + 1,
          destStart: -1,
          destEnd: -1,
          angled: false,
          image: { alt, url: resolved },
        };
      }
      return null;
    }
  }

  // Shortcut reference image: ![label]
  const alt = unescapeMarkdownText(text.slice(start + 2, altEnd));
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

  return null;
}

/** Collects link reference definitions outside fenced or indented code blocks. */
function collectReferenceDefinitions(markdown: string): Map<string, string> {
  const definitions = new Map<string, string>();
  visitMarkdownLines(markdown, (line, _start, code, _boundary, containerLine) => {
    if (code) return;
    const match = LINK_REF_DEF.exec(
      containerLine !== undefined ? stripContainerPrefix(line, true) : line,
    );
    if (match !== null) {
      const label = normalizeRefLabel(match[1]!);
      if (!definitions.has(label)) {
        definitions.set(label, imageDestination((match[2] ?? match[3]!).trim()));
      }
    }
  });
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
  let lastGt: number | undefined;
  let failedImgStarts: Set<number> | undefined;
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
    if (ch === "<") {
      lastGt ??= line.lastIndexOf(">");
      HTML_IMG_OPEN.lastIndex = pos;
      const tag =
        pos + 4 <= lastGt && HTML_IMG_OPEN.test(line)
          ? htmlImgTagAt(line, pos, (failedImgStarts ??= new Set()))
          : null;
      if (tag !== null) {
        const parsed = parseHtmlImgTag(tag);
        if (parsed !== null) {
          tokens.push({ start: pos, end: pos + tag.length, image: parsed });
        }
        pos += tag.length;
        continue;
      }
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

const mediaScanSource = cached((markdown: string): string =>
  maskMultilineCodeSpans(maskHtmlComments(markdown)),
);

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
    ? collectReferenceDefinitions(scan)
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

/**
 * Extracts inline markdown image destinations that remained inside a markdown text part
 * (e.g. inside bullet lists, blockquotes, tables, or mid-sentence prose), outside code blocks.
 */
export function extractInlineMarkdownImageUrls(markdown: string): ReadonlyArray<string> {
  if (!markdown.includes("![") && !/<img\b/i.test(markdown)) return [];
  const scan = mediaScanSource(markdown);
  const definitions = markdown.includes("]:")
    ? collectReferenceDefinitions(scan)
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
    ? collectReferenceDefinitions(scan)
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
    let lastGt: number | undefined;
    let failedImgStarts: Set<number> | undefined;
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
      if (ch === "<") {
        lastGt ??= line.lastIndexOf(">");
        HTML_IMG_OPEN.lastIndex = pos;
        const tag =
          pos + 4 <= lastGt && HTML_IMG_OPEN.test(line)
            ? htmlImgTagAt(line, pos, (failedImgStarts ??= new Set()))
            : null;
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
    ? new Set(collectReferenceDefinitions(mediaScanSource(markdown)).values())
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

/** The document with its inline HTML `<img>` tags as Markdown images. */
export const markdownWithHtmlImages = cached((markdown: string): string =>
  rewriteInlineMarkdownImageUrls(markdown, NO_REPLACEMENTS),
);

const MAY_HOLD_HTML = /<(?:!--|\/?[a-z])/i;
const AUTOLINK = /<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@(?:[^\s<>@.]+\.)+[^\s<>@.]+)>/iy;
const HTML_INLINE_TAG =
  /<\/[a-z][a-z0-9-]*[ \t]*>|<[a-z][a-z0-9-]*(?:[ \t]+[a-z_:][a-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[ \t]*\/?>/iy;
const HTML_TAG_NAME = /<\/?[a-z][a-z0-9-]*/iy;
const HTML_ATTR_NAME = /[a-z_:][a-z0-9_.:-]*/iy;
const HTML_ATTR_UNQUOTED = /[^\s"'=<>`]+/y;
const HTML_LINE_BLOCK_BREAK =
  /^(?:`{3,}(?![^`\r\n]*`)|~{3,}|#{1,6}(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$|>|(?:[-+*]|1[.)])(?:[ \t]|$))/;
const ANCHOR_TAG = /^<\/?a[\s/>]/i;
const RUBY_TAG = /^<\/?(?:ruby|rt|rp)[\s/>]/i;
const RUBY_TAGS = /(?:<\/?(?:ruby|rt|rp)(?:[\s/][^>]*)?>)*/iy;
const HTML_CHAR_REF = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/y;
const LINK_LABEL_BREAK = /[ \t]*(?:\r\n|[\r\n])/g;
const COMMENT_BLOCK_SYNTAX = /[`~>|:#=*+\t]| {4}|(?:^|\n)[ \t]*\d+[.)]/;
const isTableDelimiterLine = (line: string): boolean =>
  line.includes("-") &&
  line.includes("|") &&
  line
    .replace(/^[ \t>]+/, "")
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .every((c) => /^:?-+:?$/.test(c.trim()));
function androidAnchorImageLabel(alt: string, quoteDepth = 0): string {
  const normalized = normalizeLinkLabelText(alt, quoteDepth).trim();
  return (normalized || "image").replace(/[\\[\]|]/g, "\\$&");
}

function findBacktickSpanClose(text: string, from: number, ticks: number, limit: number): number {
  const delim = ticks === 1 ? "`" : "`".repeat(ticks);
  let s = from;
  while (s + ticks <= limit) {
    const idx = text.indexOf(delim, s);
    if (idx < 0 || idx + ticks > limit) break;
    if (text[idx - 1] !== "`" && text[idx + ticks] !== "`") return idx;
    s = idx + ticks;
    while (text[s] === "`") s += 1;
  }
  return -1;
}

function escapeLinkLabel(
  text: string,
  definitions: ReadonlyMap<string, string>,
  preserveAnchorImages: boolean,
  inTableCell = false,
): string {
  if (
    !text.includes("[") &&
    !text.includes("]") &&
    !text.endsWith("\\") &&
    (preserveAnchorImages || (!text.includes("`") && !text.includes("&")))
  ) {
    return text;
  }
  let out = "";
  let cursor = 0;
  let pos = 0;
  let bracketCache: ImageBracketCache | undefined;
  let linkTailCache: InlineLinkTailCache | undefined;
  let noBacktickClose: Set<number> | undefined;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === "\\") {
      let end = pos + 1;
      while (text[end] === "\\") end += 1;
      if ((end - pos) % 2 === 1) {
        if (end < text.length) {
          pos = end + 1;
          continue;
        }
        out += `${text.slice(cursor, end)}\\`;
        cursor = end;
        pos = end;
        continue;
      }
      pos = end;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (text[pos + ticks] === "`") ticks += 1;
      const close = noBacktickClose?.has(ticks)
        ? -1
        : findBacktickSpanClose(text, pos + ticks, ticks, text.length);
      if (close < 0) (noBacktickClose ??= new Set()).add(ticks);
      if (close >= 0 && !preserveAnchorImages) {
        const end = close + ticks;
        const span = text.slice(pos, end);
        const escaped = span.replace(/[\\[\]]/g, "\\$&");
        if (escaped !== span) {
          out += text.slice(cursor, pos) + escaped;
          cursor = end;
        }
        pos = end;
      } else {
        pos = close >= 0 ? close + ticks : pos + ticks;
      }
      continue;
    }
    if (ch === "!" && text[pos + 1] === "[") {
      bracketCache ??= createImageBracketCache();
      linkTailCache ??= createInlineLinkTailCache();
      const image = parseMarkdownImageAt(
        text,
        pos,
        definitions,
        undefined,
        bracketCache,
        linkTailCache,
      );
      if (image !== null) {
        if (!preserveAnchorImages) {
          out += text.slice(cursor, pos) + androidAnchorImageLabel(image.image.alt);
          cursor = image.end;
        }
        pos = image.end;
        continue;
      }
    }
    if (!preserveAnchorImages && ch === "&") {
      HTML_CHAR_REF.lastIndex = pos;
      if (HTML_CHAR_REF.test(text)) {
        const refEnd = HTML_CHAR_REF.lastIndex;
        const ref = text.slice(pos, refEnd);
        const decoded = decodeMarkdownString(ref);
        if (decoded !== ref) {
          const safe = decoded
            .replace(/\r\n|[\r\n]/g, " ")
            .replace(inTableCell ? /[\\[\]|`]/g : /[\\[\]]/g, "\\$&");
          out += text.slice(cursor, pos) + safe;
          cursor = refEnd;
        }
        pos = refEnd;
        continue;
      }
    }
    if (ch === "[" || ch === "]") {
      out += `${text.slice(cursor, pos)}\\${ch}`;
      cursor = pos + 1;
    }
    pos += 1;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function stripContainerPrefix(line: string, stripLeadingIndent = false): string {
  let pos = 0;
  for (;;) {
    const rest = line.slice(pos);
    const q = stripLeadingIndent ? /^[ \t]*>[ \t]?/.exec(rest) : /^ {0,3}>[ \t]?/.exec(rest);
    if (q) {
      pos += q[0].length;
      continue;
    }
    const list = stripLeadingIndent
      ? /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/.exec(rest)
      : /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/.exec(rest);
    if (list) {
      pos += list[0].length;
      continue;
    }
    break;
  }
  if (stripLeadingIndent) {
    while (line[pos] === " " || line[pos] === "\t") pos += 1;
  }
  return line.slice(pos);
}

function normalizeLinkLabelText(text: string, quoteDepth: number): string {
  if (!text.includes("\n") && !text.includes("\r")) return text;
  let out = "";
  let cursor = 0;
  LINK_LABEL_BREAK.lastIndex = 0;
  for (let m = LINK_LABEL_BREAK.exec(text); m; m = LINK_LABEL_BREAK.exec(text)) {
    out += `${text.slice(cursor, m.index)} `;
    let p = m.index + m[0].length;
    for (let i = 0; i < quoteDepth; i += 1) {
      let q = p;
      while (text[q] === " " || text[q] === "\t") q += 1;
      if (text[q] !== ">") break;
      p = q + 1 + (text[q + 1] === " " || text[q + 1] === "\t" ? 1 : 0);
    }
    while (text[p] === " " || text[p] === "\t") p += 1;
    cursor = p;
    LINK_LABEL_BREAK.lastIndex = p;
  }
  return out + text.slice(cursor);
}

function visitHtmlTagAttrs(
  tag: string,
  quoteDepth: number,
  visit: (name: string, value: string | null) => boolean | void,
  permissiveImg = false,
): void {
  HTML_TAG_NAME.lastIndex = 0;
  if (!HTML_TAG_NAME.test(tag)) return;
  let p = HTML_TAG_NAME.lastIndex;
  const skipWs = (from: number): number => {
    let cur = from;
    for (;;) {
      while (cur < tag.length && (tag[cur] === " " || tag[cur] === "\t")) cur += 1;
      if (tag[cur] !== "\n" && tag[cur] !== "\r") return cur;
      cur = tag[cur] === "\r" && tag[cur + 1] === "\n" ? cur + 2 : cur + 1;
      for (let i = 0; i < quoteDepth; i += 1) {
        let q = cur;
        while (tag[q] === " " || tag[q] === "\t") q += 1;
        if (tag[q] !== ">") break;
        cur = q + 1 + (tag[q + 1] === " " || tag[q + 1] === "\t" ? 1 : 0);
      }
    }
  };
  let afterQuoted = false;
  for (;;) {
    const beforeWs = p;
    p = skipWs(p);
    if (p >= tag.length || tag[p] === ">" || (tag[p] === "/" && tag[p + 1] === ">")) return;
    if (p === beforeWs && !(permissiveImg && afterQuoted)) return;
    afterQuoted = false;
    HTML_ATTR_NAME.lastIndex = p;
    if (!HTML_ATTR_NAME.test(tag)) return;
    const name = tag.slice(p, HTML_ATTR_NAME.lastIndex).toLowerCase();
    p = HTML_ATTR_NAME.lastIndex;
    const eqPos = skipWs(p);
    if (tag[eqPos] !== "=") {
      if (visit(name, null)) return;
      continue;
    }
    p = skipWs(eqPos + 1);
    if (p >= tag.length) return;
    const ch = tag[p]!;
    let raw: string;
    if (ch === '"' || ch === "'") {
      const valEnd = tag.indexOf(ch, p + 1);
      if (valEnd < 0) return;
      raw = tag.slice(p + 1, valEnd);
      p = valEnd + 1;
      afterQuoted = true;
    } else {
      const pattern = permissiveImg ? HTML_IMG_ATTR_UNQUOTED : HTML_ATTR_UNQUOTED;
      pattern.lastIndex = p;
      if (!pattern.test(tag)) return;
      raw = tag.slice(p, pattern.lastIndex);
      p = pattern.lastIndex;
    }
    if (visit(name, raw)) return;
  }
}

function lineContinuationPrefix(
  line: string,
  inContainer: boolean,
): { readonly cont: string; readonly blank: string; readonly quoteDepth: number } {
  if (!inContainer) return { cont: "", blank: "", quoteDepth: 0 };
  let pos = 0;
  let cont = "";
  let blank = "";
  let quoteDepth = 0;
  for (;;) {
    const rest = line.slice(pos);
    const q = /^[ \t]*>[ \t]?/.exec(rest);
    if (q) {
      cont += q[0];
      blank = cont.trimEnd();
      quoteDepth += 1;
      pos += q[0].length;
      continue;
    }
    const list = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/.exec(rest);
    if (list) {
      cont += " ".repeat(columnWidth(list[0]));
      pos += list[0].length;
      continue;
    }
    break;
  }
  const indent = /^[ \t]+/.exec(line.slice(pos));
  if (indent && (pos === 0 || columnWidth(indent[0]) >= 2)) {
    cont += " ".repeat(columnWidth(indent[0]));
  }
  return { cont, blank, quoteDepth };
}

function advanceMultilineTagLine(scan: string, at: number, quoteDepth: number): number {
  let p = scan[at] === "\r" && scan[at + 1] === "\n" ? at + 2 : at + 1;
  for (let i = 0; i < quoteDepth; i += 1) {
    let q = p;
    while (scan[q] === " " || scan[q] === "\t") q += 1;
    if (scan[q] !== ">") break;
    p = q + 1 + (scan[q + 1] === " " || scan[q + 1] === "\t" ? 1 : 0);
  }
  const wsStart = p;
  while (scan[p] === " " || scan[p] === "\t") p += 1;
  if (p >= scan.length || scan[p] === "\n" || scan[p] === "\r") return -1;
  if (columnWidth(scan.slice(wsStart, p)) < 4) {
    const lineEnd = scan.indexOf("\n", p);
    const rest = scan.slice(p, lineEnd < 0 ? undefined : lineEnd).replace(/\r$/, "");
    if (HTML_LINE_BLOCK_BREAK.test(rest)) return -1;
  }
  return p;
}

function matchMultilineHtmlTag(scan: string, at: number, quoteDepth: number): number {
  HTML_TAG_NAME.lastIndex = at;
  if (!HTML_TAG_NAME.test(scan)) return -1;
  let p = HTML_TAG_NAME.lastIndex;
  const skipWs = (from: number): number => {
    let cur = from;
    for (;;) {
      while (cur < scan.length && (scan[cur] === " " || scan[cur] === "\t")) cur += 1;
      if (scan[cur] !== "\n" && scan[cur] !== "\r") return cur;
      cur = advanceMultilineTagLine(scan, cur, quoteDepth);
      if (cur < 0) return -1;
    }
  };
  if (scan[at + 1] === "/") {
    p = skipWs(p);
    return p >= 0 && scan[p] === ">" ? p + 1 : -1;
  }
  for (;;) {
    const beforeWs = p;
    p = skipWs(p);
    if (p < 0 || p >= scan.length) return -1;
    if (scan[p] === ">") return p + 1;
    if (scan[p] === "/" && scan[p + 1] === ">") return p + 2;
    if (p === beforeWs) return -1;
    HTML_ATTR_NAME.lastIndex = p;
    if (!HTML_ATTR_NAME.test(scan)) return -1;
    p = HTML_ATTR_NAME.lastIndex;
    const eqPos = skipWs(p);
    if (eqPos < 0 || scan[eqPos] !== "=") continue;
    p = skipWs(eqPos + 1);
    if (p < 0 || p >= scan.length) return -1;
    const ch = scan[p]!;
    if (ch === '"' || ch === "'") {
      p += 1;
      while (p < scan.length && scan[p] !== ch) {
        if (scan[p] === "\n" || scan[p] === "\r") {
          p = advanceMultilineTagLine(scan, p, quoteDepth);
          if (p < 0) return -1;
        } else p += 1;
      }
      if (scan[p] !== ch) return -1;
      p += 1;
    } else {
      HTML_ATTR_UNQUOTED.lastIndex = p;
      if (!HTML_ATTR_UNQUOTED.test(scan)) return -1;
      p = HTML_ATTR_UNQUOTED.lastIndex;
    }
  }
}

type HtmlToken = readonly [
  start: number,
  end: number,
  tag: string,
  inTableCell: boolean,
  cont: string,
  blank: string,
  quoteDepth: number,
];

function appendRewrittenHtmlGroup(
  out: string[],
  source: string,
  from: number,
  tokens: ReadonlyArray<HtmlToken>,
  definitions: ReadonlyMap<string, string>,
  preserveAnchorImages: boolean,
): number {
  const paired = new Map<HtmlToken, string>();
  const openAnchors: Array<{ token: HtmlToken; href: string | undefined }> = [];
  let ruby: { readings: HtmlToken[]; fallback: boolean; reading?: HtmlToken } | undefined;
  for (const token of tokens) {
    const tag = token[2];
    if (ANCHOR_TAG.test(tag)) {
      if (tag[1] !== "/") {
        let href: string | undefined;
        visitHtmlTagAttrs(tag, token[6], (name, raw) => {
          if (name !== "href") return;
          const val = raw === null ? "" : decodeHtmlAttr(raw).trim();
          if (/^(?:https?|mailto):/i.test(val)) href = val;
          return true;
        });
        openAnchors.push({ token, href });
      } else {
        const open = openAnchors.pop();
        if (open?.href)
          paired.set(open.token, "[").set(token, `](<${mediaDestination(open.href)}>)`);
      }
    } else if (RUBY_TAG.test(tag)) {
      const name = /^<\/?([a-z]+)/i.exec(tag)![1]!.toLowerCase();
      const closing = tag[1] === "/";
      if (name === "ruby" && !closing) ruby = { readings: [], fallback: false };
      if (!ruby) continue;
      if (name === "rp") ruby.fallback = true;
      if (name === "rt" && !closing) ruby.reading = token;
      if (closing && name !== "rp" && ruby.reading) {
        ruby.readings.push(ruby.reading, token);
        ruby.reading = undefined;
      }
      if (name === "ruby" && closing) {
        if (!ruby.fallback) ruby.readings.forEach((t, pos) => paired.set(t, pos % 2 ? ")" : " ("));
        ruby = undefined;
      }
    }
  }
  let cursor = from;
  let openCount = 0;
  const openQuoteDepths: number[] = [];
  for (const token of tokens) {
    const [start, end, tag, inTableCell, cont, blank, quoteDepth] = token;
    const text = source.slice(cursor, start);
    if (text) {
      out.push(
        openCount > 0
          ? escapeLinkLabel(
              normalizeLinkLabelText(text, Math.max(openQuoteDepths.at(-1) ?? 0, quoteDepth)),
              definitions,
              preserveAnchorImages,
              inTableCell,
            )
          : text,
      );
    }
    let rep = paired.get(token) ?? "";
    if (rep === ")" && RUBY_TAG.test(tag)) {
      RUBY_TAGS.lastIndex = end;
      RUBY_TAGS.test(source);
      const next = source[RUBY_TAGS.lastIndex];
      rep = next === undefined || /\s/.test(next) ? ")" : /[*_~]/.test(next) ? ")\u200B" : ") ";
    } else if (ANCHOR_TAG.test(tag)) {
      const prev = out.at(-1);
      if (
        rep === "[" &&
        openCount === 0 &&
        prev?.endsWith("!") &&
        !isEscapedAt(prev, prev.length - 1)
      )
        out[out.length - 1] = `${prev.slice(0, -1)}\\!`;
      if (rep) {
        if (rep === "[") {
          openCount += 1;
          openQuoteDepths.push(quoteDepth);
        } else {
          openCount -= 1;
          openQuoteDepths.pop();
        }
      }
    } else if (/^<\/?br[\s/>]/i.test(tag)) {
      rep = inTableCell ? "&#10;" : openCount > 0 ? " " : `  \n${cont}`;
    } else if (/^<\/?(?:summary|p|div|details|h[1-6]|li|ul|ol)[\s/>]/i.test(tag)) {
      const sep = openCount > 0 ? " " : inTableCell ? "&#10;" : `\n${blank}\n${cont}`;
      rep = /^<summary[\s/>]/i.test(tag)
        ? `${sep}**`
        : /^<\/summary\s*>/i.test(tag)
          ? `**${sep}`
          : sep;
    } else if (/^<img[\s/>]/i.test(tag)) {
      const parsed = parseHtmlImgTag(tag, quoteDepth);
      if (parsed) {
        rep =
          openCount > 0 && !preserveAnchorImages
            ? androidAnchorImageLabel(parsed.alt, Math.max(openQuoteDepths.at(-1) ?? 0, quoteDepth))
            : mediaMarkdown(parsed.alt, mediaDestination(parsed.url), "image");
      }
    }
    if (rep) out.push(rep);
    cursor = end;
  }
  return cursor;
}

function skipNonHtmlAt(
  source: string,
  line: string,
  start: number,
  pos: number,
  definitions: ReadonlyMap<string, string>,
  quoteDepth: number,
  allowMultiline: boolean,
  bracketCache: ImageBracketCache,
  linkTailCache: InlineLinkTailCache,
): number {
  const ch = line[pos]!;
  if (ch === "\\" && pos + 1 < line.length) return start + pos + 2;
  if (ch === "!" && line[pos + 1] === "[") {
    const img = parseMarkdownImageAt(
      source,
      start + pos,
      definitions,
      allowMultiline ? quoteDepth : undefined,
      bracketCache,
      linkTailCache,
    );
    return img !== null ? img.end : -1;
  }
  if (ch === "]" && line[pos + 1] === "(") {
    const tail = parseInlineLinkTail(
      source,
      start + pos + 1,
      allowMultiline ? quoteDepth : undefined,
      linkTailCache,
    );
    return tail !== null ? tail.end : -1;
  }
  return -1;
}

function maskHtmlComments(source: string): string {
  if (!source.includes("<!--")) return source;
  const definitions = source.includes("]:") ? collectReferenceDefinitions(source) : NO_REPLACEMENTS;
  let current = source;
  for (let pass = 0; pass < 32; pass += 1) {
    const bracketCache = createImageBracketCache();
    const linkTailCache = createInlineLinkTailCache();
    const lines: Array<{
      readonly line: string;
      readonly start: number;
      readonly code: boolean;
      readonly boundary: "start" | "around" | undefined;
      readonly containerLine: number | undefined;
    }> = [];
    visitMarkdownLines(current, (line, start, code, boundary, containerLine) => {
      lines.push({ line, start, code, boundary, containerLine });
    });
    const paraEnd = new Array<number>(lines.length);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const cur = lines[i]!;
      const curEnd = cur.start + cur.line.length;
      const next = lines[i + 1];
      paraEnd[i] =
        !cur.code &&
        cur.boundary !== "around" &&
        next !== undefined &&
        !next.code &&
        next.boundary !== "start" &&
        next.boundary !== "around" &&
        next.start <= curEnd + 1
          ? paraEnd[i + 1]!
          : curEnd;
    }

    const ranges: Array<readonly [number, number]> = [];
    const scanLastGt = current.lastIndexOf(">");
    let inTable = false;
    let prevEnd = -1;
    let skipUntil = -1;
    let noCommentClose = false;
    let noBacktickCloseParaEnd = -1;
    let noBacktickClose: Set<number> | undefined;
    for (let i = 0; i < lines.length; i += 1) {
      const { line, start, code, boundary, containerLine } = lines[i]!;
      const hadBlank = prevEnd >= 0 && start > prevEnd + 1;
      prevEnd = start + line.length;
      if (hadBlank) inTable = false;
      if (code) {
        inTable = false;
        continue;
      }
      let pos = 0;
      if (skipUntil >= 0) {
        if (start + line.length <= skipUntil) continue;
        pos = Math.max(0, skipUntil - start);
        skipUntil = -1;
      }
      if (pos === 0 && isTableDelimiterLine(line)) {
        inTable = true;
        continue;
      }
      const nextStart = start + line.length + 1;
      const nextEnd = nextStart < current.length ? current.indexOf("\n", nextStart) : -1;
      const inTableCell =
        isTableDelimiterLine(
          nextStart < current.length
            ? current.slice(nextStart, nextEnd < 0 ? undefined : nextEnd)
            : "",
        ) ||
        (inTable && line.includes("|"));
      if (!inTableCell) inTable = false;
      if (
        pos === 0 &&
        LINK_REF_DEF.test(containerLine !== undefined ? stripContainerPrefix(line, true) : line)
      )
        continue;
      const sourceLine = current === source ? line : source.slice(start, start + line.length);
      const { quoteDepth } = lineContinuationPrefix(sourceLine, containerLine !== undefined);
      const allowMultiline = boundary !== "around" && !inTableCell;
      const lineParaEnd = paraEnd[i]!;
      if (lineParaEnd !== noBacktickCloseParaEnd) {
        noBacktickCloseParaEnd = lineParaEnd;
        noBacktickClose = undefined;
      }
      let lastGt: number | undefined;
      let failedImgStarts: Set<number> | undefined;
      const advanceTo = (end: number): boolean => {
        if (end > start + line.length) {
          skipUntil = end;
          return true;
        }
        pos = end - start;
        return false;
      };
      while (pos < line.length) {
        const skipped = skipNonHtmlAt(
          current,
          line,
          start,
          pos,
          definitions,
          quoteDepth,
          allowMultiline,
          bracketCache,
          linkTailCache,
        );
        if (skipped >= 0) {
          if (advanceTo(skipped)) break;
          continue;
        }
        const ch = line[pos]!;
        if (ch === "`") {
          let ticks = 1;
          while (line[pos + ticks] === "`") ticks += 1;
          const close = noBacktickClose?.has(ticks)
            ? -1
            : findBacktickSpanClose(current, start + pos + ticks, ticks, lineParaEnd);
          if (close >= 0) {
            if (advanceTo(close + ticks)) break;
          } else {
            (noBacktickClose ??= new Set()).add(ticks);
            pos += ticks;
          }
        } else if (ch === "<" && line.startsWith("<!--", pos)) {
          const close = noCommentClose ? -1 : current.indexOf("-->", start + pos + 4);
          if (close >= 0) {
            if (close > start + pos + 4) ranges.push([start + pos + 4, close]);
            if (advanceTo(close + 3)) break;
          } else {
            noCommentClose = true;
            pos += 4;
          }
        } else if (ch === "<") {
          if (start + pos >= scanLastGt) {
            pos += 1;
            continue;
          }
          lastGt ??= line.lastIndexOf(">");
          if (pos < lastGt) {
            AUTOLINK.lastIndex = HTML_INLINE_TAG.lastIndex = pos;
            if (AUTOLINK.test(line)) {
              pos = AUTOLINK.lastIndex;
              continue;
            }
            if (HTML_INLINE_TAG.test(line)) {
              pos = HTML_INLINE_TAG.lastIndex;
              continue;
            }
            HTML_IMG_OPEN.lastIndex = pos;
            const imgTag =
              pos + 4 <= lastGt && HTML_IMG_OPEN.test(line)
                ? htmlImgTagAt(line, pos, (failedImgStarts ??= new Set()))
                : null;
            if (imgTag !== null) {
              pos += imgTag.length;
              continue;
            }
          }
          const mlEnd = allowMultiline
            ? matchMultilineHtmlTag(current, start + pos, quoteDepth)
            : -1;
          if (mlEnd > start + pos) {
            if (advanceTo(mlEnd)) break;
          } else pos += 1;
        } else pos += 1;
      }
    }

    if (ranges.length === 0) break;
    let nextText = "";
    let cursor = 0;
    let recheck = false;
    for (const [start, end] of ranges) {
      const body = current.slice(start, end);
      const masked = body.replace(/[^\r\n]/g, "x");
      if (masked !== body) {
        if ((body.includes("\n") || body.includes("\r")) && COMMENT_BLOCK_SYNTAX.test(body)) {
          recheck = true;
        }
        nextText += current.slice(cursor, start) + masked;
        cursor = end;
      }
    }
    if (cursor === 0) break;
    current = nextText + current.slice(cursor);
    if (!recheck) break;
  }
  return current;
}

const htmlScanSource = mediaScanSource;

function scanMarkdownHtml(
  source: string,
  scan: string,
  onToken: (token: HtmlToken) => boolean | void,
  onFlush: () => void,
  stopOnOpenComment = false,
  definitions: ReadonlyMap<string, string> = source.includes("]:")
    ? collectReferenceDefinitions(scan)
    : NO_REPLACEMENTS,
): boolean {
  const bracketCache = createImageBracketCache();
  const linkTailCache = createInlineLinkTailCache();
  const scanLastGt = scan.lastIndexOf(">");
  let inTable = false;
  let commentStart = -1;
  let noCommentClose = false;
  let prevEnd = -1;
  let skipUntil = -1;
  let stopped = false;
  visitMarkdownLines(scan, (line, start, code, boundary, containerLine) => {
    if (stopped) return;
    const hadBlank = prevEnd >= 0 && start > prevEnd + 1;
    prevEnd = start + line.length;
    if (hadBlank) inTable = false;
    let pos = 0;
    if (skipUntil >= 0) {
      if (start + line.length <= skipUntil) return;
      pos = Math.max(0, skipUntil - start);
      skipUntil = -1;
    }
    let closedComment = false;
    if (commentStart >= 0) {
      const close = line.indexOf("-->", pos);
      if (close < 0) return;
      const end = start + close + 3;
      if (onToken([commentStart, end, source.slice(commentStart, end), false, "", "", 0])) {
        stopped = true;
        return;
      }
      commentStart = -1;
      pos = close + 3;
      closedComment = true;
      if (code) {
        inTable = false;
        onFlush();
        return;
      }
    }
    if (code) {
      inTable = false;
      onFlush();
      return;
    }
    if (
      !closedComment &&
      pos === 0 &&
      (hadBlank || boundary === "start" || boundary === "around")
    ) {
      onFlush();
    }
    if (!closedComment && pos === 0 && isTableDelimiterLine(line)) {
      inTable = true;
      return;
    }
    const nextStart = start + line.length + 1;
    const nextEnd = nextStart < scan.length ? scan.indexOf("\n", nextStart) : -1;
    const inTableCell =
      isTableDelimiterLine(
        nextStart < scan.length ? scan.slice(nextStart, nextEnd < 0 ? undefined : nextEnd) : "",
      ) ||
      (inTable && line.includes("|"));
    if (!inTableCell) inTable = false;
    if (
      !closedComment &&
      pos === 0 &&
      LINK_REF_DEF.test(containerLine !== undefined ? stripContainerPrefix(line, true) : line)
    )
      return;
    const sourceLine = scan === source ? line : source.slice(start, start + line.length);
    const { cont, blank, quoteDepth } = lineContinuationPrefix(
      sourceLine,
      containerLine !== undefined,
    );
    const allowMultiline = boundary !== "around" && !inTableCell;
    let lastGt: number | undefined;
    let failedImgStarts: Set<number> | undefined;
    let noBacktickClose: Set<number> | undefined;
    const advanceTo = (end: number): boolean => {
      if (end > start + line.length) {
        skipUntil = end;
        return true;
      }
      pos = end - start;
      return false;
    };
    const emit = (s: number, e: number): boolean => {
      if (onToken([s, e, source.slice(s, e), inTableCell, cont, blank, quoteDepth])) {
        stopped = true;
        return true;
      }
      return false;
    };
    while (pos < line.length) {
      if (commentStart >= 0) {
        const close = line.indexOf("-->", pos);
        if (close < 0) return;
        if (emit(commentStart, start + close + 3)) return;
        commentStart = -1;
        pos = close + 3;
        continue;
      }
      const skipped = skipNonHtmlAt(
        scan,
        line,
        start,
        pos,
        definitions,
        quoteDepth,
        allowMultiline,
        bracketCache,
        linkTailCache,
      );
      if (skipped >= 0) {
        if (advanceTo(skipped)) return;
        continue;
      }
      const ch = line[pos]!;
      if (ch === "`") {
        let ticks = 1;
        while (line[pos + ticks] === "`") ticks += 1;
        const close = noBacktickClose?.has(ticks)
          ? -1
          : findBacktickSpanClose(line, pos + ticks, ticks, line.length);
        if (close < 0) (noBacktickClose ??= new Set()).add(ticks);
        pos = close >= 0 ? close + ticks : pos + ticks;
      } else if (ch === "<" && line.startsWith("<!--", pos)) {
        if (noCommentClose) {
          pos += 4;
        } else {
          const close = line.indexOf("-->", pos + 4);
          if (close >= 0) {
            if (emit(start + pos, start + close + 3)) return;
            pos = close + 3;
          } else if (stopOnOpenComment) {
            stopped = true;
            return;
          } else if (scan.indexOf("-->", start + pos + 4) >= 0) {
            commentStart = start + pos;
            return;
          } else {
            noCommentClose = true;
            pos += 4;
          }
        }
      } else if (ch === "<") {
        if (start + pos >= scanLastGt) {
          pos += 1;
          continue;
        }
        lastGt ??= line.lastIndexOf(">");
        if (pos < lastGt) {
          AUTOLINK.lastIndex = HTML_INLINE_TAG.lastIndex = pos;
          if (AUTOLINK.test(line)) {
            pos = AUTOLINK.lastIndex;
            continue;
          }
          if (HTML_INLINE_TAG.test(line)) {
            if (emit(start + pos, start + HTML_INLINE_TAG.lastIndex)) return;
            pos = HTML_INLINE_TAG.lastIndex;
            continue;
          }
          HTML_IMG_OPEN.lastIndex = pos;
          const imgTag =
            pos + 4 <= lastGt && HTML_IMG_OPEN.test(line)
              ? htmlImgTagAt(line, pos, (failedImgStarts ??= new Set()))
              : null;
          if (imgTag !== null) {
            if (emit(start + pos, start + pos + imgTag.length)) return;
            pos += imgTag.length;
            continue;
          }
        }
        const mlEnd = allowMultiline ? matchMultilineHtmlTag(scan, start + pos, quoteDepth) : -1;
        if (mlEnd > start + pos) {
          if (emit(start + pos, mlEnd)) return;
          if (advanceTo(mlEnd)) return;
        } else pos += 1;
      } else pos += 1;
    }
    if (boundary === "around" && commentStart < 0) onFlush();
  });
  return stopped;
}

const noop = () => {};

function blockNeedsHtml(block: string): boolean {
  if (!MAY_HOLD_HTML.test(block) || (!block.includes(">") && !block.includes("<!--"))) {
    return false;
  }
  return scanMarkdownHtml(block, htmlScanSource(block), () => true, noop, true);
}

function rewriteMarkdownHtml(markdown: string, preserveAnchorImages: boolean): string {
  if (!MAY_HOLD_HTML.test(markdown) || !markdown.includes(">")) return markdown;
  const scan = htmlScanSource(markdown);
  const definitions = markdown.includes("]:") ? collectReferenceDefinitions(scan) : NO_REPLACEMENTS;
  const out: string[] = [];
  let cursor = 0;
  let current: HtmlToken[] = [];
  const flush = () => {
    if (current.length === 0) return;
    cursor = appendRewrittenHtmlGroup(
      out,
      markdown,
      cursor,
      current,
      definitions,
      preserveAnchorImages,
    );
    current = [];
  };
  scanMarkdownHtml(
    markdown,
    scan,
    (token) => {
      current.push(token);
    },
    flush,
    false,
    definitions,
  );
  flush();
  return cursor === 0 ? markdown : out.join("") + markdown.slice(cursor);
}

const markdownWithHtmlFlatAnchorImages = cached((markdown: string): string =>
  rewriteMarkdownHtml(markdown, false),
);
const markdownWithHtmlNestedAnchorImages = cached((markdown: string): string =>
  rewriteMarkdownHtml(markdown, true),
);

/** Rewrites HTML outside code, link destinations, and autolinks so native renderers match apps/mobile. */
export function markdownWithHtml(markdown: string, preserveAnchorImages = false): string {
  return preserveAnchorImages
    ? markdownWithHtmlNestedAnchorImages(markdown)
    : markdownWithHtmlFlatAnchorImages(markdown);
}

function wholePreparedMarkdown(
  text: string,
  nativeAutolinks: boolean,
  windowsDrivePaths?: boolean,
) {
  const markdown = markdownWithHtml(text, nativeAutolinks);
  return markdownWithMultilineFileLinks(
    nativeAutolinks ? markdownWithNativeAutolinks(markdown) : markdown,
    windowsDrivePaths,
  );
}

function streamedPreparedMarkdown(nativeAutolinks: boolean, windowsDrivePaths?: boolean) {
  const fileLink = inlineCodeFileLinkRegexFor(windowsDrivePaths);
  const prepared = (block: string) =>
    multilineFileLinks(nativeAutolinks ? wrapNativeAutolinks(block) : block, fileLink);
  const fold = createMarkdownBlockFold(
    // HTML is rewritten whole so `<ruby>`, `<a>`, comments, and `<img>` definitions stay paired.
    (source) => {
      if (blockNeedsHtml(source)) return null;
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
      blockNeedsHtml(blocks.tail) ||
      (blocks.finished.opensTag && mayShareUnfinishedHtmlTag.later(blocks.tail))
    ) {
      return wholePreparedMarkdown(text, nativeAutolinks, windowsDrivePaths);
    }
    return blocks.finished.markdown + prepared(blocks.tail).markdown;
  });
}

const preparedByOptions = new Map<string, (text: string) => string>();

/**
 * The Markdown the native view is given: HTML images as Markdown images, multiline file paths as
 * links, and bare URLs as `<url>` where the renderer parses with md4c (`nativeAutolinks`). A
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
