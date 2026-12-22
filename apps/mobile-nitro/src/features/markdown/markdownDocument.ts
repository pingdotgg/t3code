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
const HTML_IMG_OPEN = /<img\b/iy;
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
 * The `<img>` tag starting at `start`, through the `>` that closes it. A quoted attribute value
 * may hold `>`, and a quote only opens a value right after `=`: `alt=it's` is one bare value.
 */
function htmlImgTagAt(text: string, start: number): string | null {
  HTML_IMG_OPEN.lastIndex = start;
  if (!HTML_IMG_OPEN.test(text)) return null;
  let quote: string | null = null;
  let afterEquals = false;
  for (let index = HTML_IMG_OPEN.lastIndex; index < text.length; index += 1) {
    const ch = text[index]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === ">") {
      return text.slice(start, index + 1);
    } else if ((ch === '"' || ch === "'") && afterEquals) {
      quote = ch;
    } else if (ch !== " " && ch !== "\t") {
      afterEquals = ch === "=";
    }
  }
  return null;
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

const mediaScanSource = cached(maskMultilineCodeSpans);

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

/** The document with its inline HTML `<img>` tags as Markdown images. */
export const markdownWithHtmlImages = cached((markdown: string): string =>
  rewriteInlineMarkdownImageUrls(markdown, NO_REPLACEMENTS),
);

const HTML_IMAGE = /<img\b/i;

// The inline tags chat rewrites outside code, matching how apps/mobile's markdownWithHtml renders
// them; block-level tags stay untouched for the native view's own HTML block handling.
const INLINE_TAG_NAMES = new Set([
  "a",
  "abbr",
  "b",
  "br",
  "cite",
  "code",
  "del",
  "em",
  "font",
  "i",
  "ins",
  "kbd",
  "mark",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
]);
const INLINE_HTML_TAG =
  /<\/?(?:a|abbr|b|br|cite|code|del|em|font|i|ins|kbd|mark|q|rp|rt|ruby|s|samp|small|span|strong|sub|sup|time|u|var)[\s/>]/i;
const INLINE_HTML_NAME = /<\/?([a-z][a-z\d-]*)/iy;
const HTML_COMMENT_OPEN = "<!--";
const MAY_HOLD_INLINE_HTML = /<(?:!--|\/?[a-z])/i;

/** Whether the markdown can hold an inline tag or comment at all, so most messages skip the pass. */
export function markdownHasInlineHtml(markdown: string): boolean {
  return MAY_HOLD_INLINE_HTML.test(markdown);
}

/**
 * The whitelisted inline tag starting at `start`, through the `>` that closes it. A quoted
 * attribute value may hold `>`, and a quote only opens a value right after `=`: `title=it's` is
 * one bare value. Null for other names, a tag whose `>` is missing on this text, or an escaped `<`.
 */
function htmlInlineTagAt(text: string, start: number): { tag: string; name: string } | null {
  INLINE_HTML_NAME.lastIndex = start;
  const opening = INLINE_HTML_NAME.exec(text);
  if (opening === null) return null;
  const name = opening[1]!.toLowerCase();
  if (!INLINE_TAG_NAMES.has(name)) return null;
  const after = text[INLINE_HTML_NAME.lastIndex];
  if (after === undefined || !/[\s/>]/.test(after)) return null;
  let quote: string | null = null;
  let afterEquals = false;
  for (let index = INLINE_HTML_NAME.lastIndex; index < text.length; index += 1) {
    const ch = text[index]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === ">") {
      return { tag: text.slice(start, index + 1), name };
    } else if ((ch === '"' || ch === "'") && afterEquals) {
      quote = ch;
    } else if (ch !== " " && ch !== "\t") {
      afterEquals = ch === "=";
    }
  }
  return null;
}

function htmlAttribute(tag: string, name: string): string | null {
  HTML_ATTR.lastIndex = 0;
  for (const match of tag.matchAll(HTML_ATTR)) {
    if (match[1]!.toLowerCase() === name) {
      return decodeHtmlAttr(match[2] ?? match[3] ?? match[4] ?? "");
    }
  }
  return null;
}

/** One collected tag or comment: `name` is empty for a comment. `cell` is a table row line. */
interface InlineHtmlToken {
  readonly tag: string;
  readonly name: string;
  readonly index: number;
  readonly cell: boolean;
}

/** The inline tags and comments outside code, in document order, with their scan offsets. */
function collectInlineHtmlTokens(scan: string): ReadonlyArray<InlineHtmlToken> {
  const tokens: InlineHtmlToken[] = [];
  visitMarkdownLines(scan, (line, start, code) => {
    if (code) return;
    const cell = /^\s*\|/.test(line);
    let pos = 0;
    while (pos < line.length) {
      const ch = line[pos]!;
      // Skip inline code spans (`...`).
      if (ch === "`") {
        let ticks = 1;
        while (pos + ticks < line.length && line[pos + ticks] === "`") ticks += 1;
        const close = line.indexOf("`".repeat(ticks), pos + ticks);
        pos = close >= 0 ? close + ticks : pos + ticks;
        continue;
      }
      if (ch === "<" && !isEscapedAt(line, pos)) {
        if (line.startsWith(HTML_COMMENT_OPEN, pos)) {
          const end = line.indexOf("-->", pos + 4);
          if (end >= 0) {
            tokens.push({ tag: line.slice(pos, end + 3), name: "", index: start + pos, cell });
            pos = end + 3;
            continue;
          }
        } else {
          const found = htmlInlineTagAt(line, pos);
          if (found !== null) {
            tokens.push({ ...found, index: start + pos, cell });
            pos += found.tag.length;
            continue;
          }
        }
      }
      pos += 1;
    }
  });
  return tokens;
}

/** One replacement per tag, taken in order; a cursor because `shift` copies a large array. */
type TagReplacements = { readonly pending: readonly string[]; next: number };

function nextReplacement(replacements: TagReplacements): string {
  return replacements.pending[replacements.next++] ?? "";
}

/** Replacements for the anchor tags and how many emitted links are open. */
type AnchorState = TagReplacements & { open: number; lineEnd?: boolean };

/**
 * Pairs `<a>` tags in order. Only a closed anchor with an http(s) or mailto href becomes a
 * Markdown link; any other anchor keeps its text unlinked.
 */
function anchorReplacements(tokens: ReadonlyArray<InlineHtmlToken>): AnchorState {
  const pending = tokens.map(() => "");
  const open: Array<{ index: number; href: string | undefined }> = [];
  tokens.forEach((token, index) => {
    if (token.name !== "a") return;
    if (token.tag[1] !== "/") {
      const href = htmlAttribute(token.tag, "href")?.trim();
      open.push({ index, href: href && /^(?:https?|mailto):/i.test(href) ? href : undefined });
      return;
    }
    const opening = open.pop();
    if (!opening?.href) return;
    pending[opening.index] = "[";
    pending[index] = `](<${mediaDestination(opening.href)}>)`;
  });
  return { pending, next: 0, open: 0 };
}

/**
 * Brackets each `<rt>` reading of a `<ruby>` that has no `<rp>` fallback, so the reading stays
 * apart from its base text. An `<rp>` already supplies its own brackets as kept text.
 */
function rubyReplacements(tokens: ReadonlyArray<InlineHtmlToken>): TagReplacements {
  const pending = tokens.map(() => "");
  let ruby: { readings: number[]; fallback: boolean; reading?: number } | undefined;
  tokens.forEach((token, index) => {
    if (token.name !== "ruby" && token.name !== "rt" && token.name !== "rp") return;
    const closing = token.tag[1] === "/";
    if (token.name === "ruby" && !closing) ruby = { readings: [], fallback: false };
    if (!ruby) return;
    if (token.name === "rp") ruby.fallback = true;
    if (token.name === "rt" && !closing) ruby.reading = index;
    // `</ruby>` also ends a reading whose `</rt>` was omitted.
    if (closing && token.name !== "rp" && ruby.reading !== undefined) {
      ruby.readings.push(ruby.reading, index);
      ruby.reading = undefined;
    }
    if (token.name !== "ruby" || !closing) return;
    if (!ruby.fallback) {
      ruby.readings.forEach((tagIndex, position) => {
        pending[tagIndex] = position % 2 ? ")" : " (";
      });
    }
    ruby = undefined;
  });
  return { pending, next: 0 };
}

const RUBY_TAGS = /(?:<\/?(?:ruby|rt|rp)(?:[\s/][^>]*)?>)*/iy;

// A space before a closing `**`, `*` or `~~` would stop it closing, and so would `)` before
// a letter, so a zero-width space stands between them.
function readingEnd(text: string, index: number): string {
  RUBY_TAGS.lastIndex = index;
  RUBY_TAGS.test(text);
  const next = text[RUBY_TAGS.lastIndex];
  if (next === undefined || /\s/.test(next)) return ")";
  return /[*_~]/.test(next) ? ")\u200B" : ") ";
}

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

function inlineTagReplacement(
  token: InlineHtmlToken,
  anchors: AnchorState,
  ruby: TagReplacements,
): string {
  if (token.name === "") return "";
  if (token.name === "ruby" || token.name === "rt" || token.name === "rp") {
    return nextReplacement(ruby);
  }
  if (token.name === "a") {
    const replacement = nextReplacement(anchors);
    if (replacement === "[") anchors.open += 1;
    else if (replacement) anchors.open -= 1;
    return replacement;
  }
  // A raw newline would end the table row; both parsers decode this reference to one inside the cell.
  if (token.name === "br") {
    return token.cell ? "&#10;" : anchors.open > 0 && anchors.lineEnd ? "\\\n" : "  \n";
  }
  return "";
}

/** The document with its inline HTML tags as Markdown, the way apps/mobile's markdownWithHtml does. */
export const markdownWithInlineHtml = cached((markdown: string): string => {
  if (!MAY_HOLD_INLINE_HTML.test(markdown)) return markdown;
  const scan = mediaScanSource(markdown);
  const tokens = collectInlineHtmlTokens(scan);
  if (tokens.length === 0) return markdown;
  const anchors = anchorReplacements(tokens);
  const ruby = rubyReplacements(tokens);
  // Kept as non-empty parts: reading the end of a `+=`-built string makes V8 copy all of it.
  const parts: string[] = [];
  const append = (part: string) => {
    if (part) parts.push(part);
  };
  let end = 0;
  for (const token of tokens) {
    const text = markdown.slice(end, token.index);
    append(anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
    let replacement = inlineTagReplacement(token, anchors, ruby);
    if (replacement === ")" && (token.name === "rt" || token.name === "ruby")) {
      replacement = readingEnd(scan, token.index + token.tag.length);
    }
    if (replacement === "[" && partsEndInBang(parts)) {
      parts[parts.length - 1] = `${parts.at(-1)!.slice(0, -1)}\\!`;
    }
    append(
      anchors.open > 0
        ? labelOutput(
            // A block tag's lone space is dropped here, but a `<br>` needs both spaces of "  \n".
            /[\s[]/.test(parts.at(-1)?.at(-1) ?? "")
              ? replacement.replace(/^ (?! )/, "")
              : replacement,
            anchors,
          )
        : replacement,
    );
    if (token.name === "br" && anchors.open > 0) anchors.lineEnd = true;
    end = token.index + token.tag.length;
  }
  const text = markdown.slice(end);
  append(anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
  return parts.join("");
});

function wholePreparedMarkdown(
  text: string,
  nativeAutolinks: boolean,
  windowsDrivePaths?: boolean,
) {
  const markdown = markdownWithHtmlImages(markdownWithInlineHtml(text));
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
    // An `<img>` is rewritten with the link definitions of the whole document, and inline HTML
    // tags pair across the whole document.
    (source) => {
      if (HTML_IMAGE.test(source) || INLINE_HTML_TAG.test(source)) return null;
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
      INLINE_HTML_TAG.test(blocks.tail) ||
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
