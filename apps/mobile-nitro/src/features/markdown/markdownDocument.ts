import { mediaMimeType, mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { fileBasename, isWindowsAbsolutePath } from "@t3tools/shared/path";
import {
  markdownCodeRanges,
  markdownLinkLabelRanges,
  markdownHtmlTags,
  markdownHtmlFenceRanges,
  decodeMarkdownDestination,
  markdownReferenceDefinitionUrls,
  markdownReferenceDefinitionsForFragments,
  splitLeadingBom,
  markdownTableLineRanges,
  markdownWithTableBreaks,
} from "@t3tools/shared/markdownNativeDocument";
import { fileLinkLabel } from "@t3tools/shared/fileLinks";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import {
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  INLINE_CODE_FILE_LINK_REGEX,
  inlineCodeFilePathCandidate,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";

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
  first = first.trim();
  second = second.trim();
  if (first === "" || /^\s*\[\s*\]\s*$/.test(first)) return second;
  if (second === "" || /^\s*\[\s*\]\s*$/.test(second)) return first;
  return `${first.slice(0, -1)},${second.slice(1)}`;
}
const SCHEME = /^[a-z][a-z\d+.-]*:/i;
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

function isInlineCodeFileLink(code: string): boolean {
  return (
    INLINE_CODE_FILE_LINK_REGEX.test(code) ||
    (/\s/.test(code) && inlineCodeFilePathCandidate(code) !== null)
  );
}

/**
 * Rewrites multiline inline code spans containing file paths (e.g. paths wrapped across lines or
 * inside blockquotes) into explicit Markdown links so native renderers link them whole.
 * Skips scanning single-line or backtick-free strings.
 */
const multilineFileLinks = cached((markdown: string) => {
  if (!markdown.includes("`") || (!markdown.includes("\n") && !markdown.includes("\r"))) {
    return { markdown, lineBySourceLine: null };
  }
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
  if (fence !== null) fencedRanges.push([fenceStart, markdown.length]);

  let fenceIndex = 0;
  const fenceAt = (index: number) => {
    while (fencedRanges[fenceIndex] && fencedRanges[fenceIndex]![1] <= index) fenceIndex++;
    const range = fencedRanges[fenceIndex];
    return range && range[0] <= index ? range : undefined;
  };

  const collapsedRanges: Array<readonly [number, number]> = [];
  let out = "";
  let cursor = 0;
  let pos = 0;
  while (pos < markdown.length) {
    const tickStart = markdown.indexOf("`", pos);
    if (tickStart < 0) break;
    const range = fenceAt(tickStart);
    if (range) {
      pos = range[1];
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
      pos = tickStart + ticks;
      continue;
    }
    const raw = markdown.slice(tickStart + ticks, close);
    const spanEnd = close + ticks;
    if (/[\r\n]/.test(raw) && !fenceAt(close)) {
      const code = raw.replace(INLINE_CODE_SOURCE_CONTINUATION, " ").trim();
      if (
        isInlineCodeFileLink(code) &&
        parseMarkdownFileLink(code) !== null &&
        !/[<>]/.test(code)
      ) {
        const escaped = code.replace(/[\\[\]&|]/g, "\\$&");
        out += markdown.slice(cursor, tickStart);
        out += `[${escaped}](<${escaped}>)`;
        cursor = spanEnd;
        collapsedRanges.push([tickStart, spanEnd]);
      }
    }
    pos = spanEnd;
  }
  if (cursor === 0) return { markdown, lineBySourceLine: null };
  const lineBySourceLine = [0];
  let line = 0;
  let rangeIndex = 0;
  for (const ending of markdown.matchAll(/\r\n|[\r\n]/g)) {
    while (collapsedRanges[rangeIndex] && collapsedRanges[rangeIndex]![1] <= ending.index)
      rangeIndex++;
    const range = collapsedRanges[rangeIndex];
    if (!range || ending.index < range[0]) line++;
    lineBySourceLine.push(line);
  }
  return { markdown: out + markdown.slice(cursor), lineBySourceLine };
});

export const markdownWithMultilineFileLinks = (markdown: string) =>
  multilineFileLinks(markdown).markdown;

function nativeHtmlFenceSource(markdown: string): string {
  if (!/<(?:details|summary)(?=[\s/>])/i.test(markdown) || !/`{3}|~{3}/.test(markdown))
    return markdown;
  const fences = markdownHtmlFenceRanges(markdown);
  if (fences.length === 0) return markdown;
  let result = "";
  let cursor = 0;
  const append = (text: string) => {
    if (result.endsWith("\r") && text.startsWith("\n")) result += " ";
    result += text;
  };
  const literalRanges = markdownCodeRanges(markdown);
  let rangeIndex = 0;
  let literalEnd = 0;
  const tags = [];
  for (const tag of markdownHtmlTags(markdown)) {
    // A tag's own exclusion starts at the tag; enclosing code starts before it.
    while (literalRanges[rangeIndex] && literalRanges[rangeIndex]![0] < tag.index) {
      literalEnd = Math.max(literalEnd, literalRanges[rangeIndex]![1]);
      rangeIndex += 1;
    }
    if (literalEnd >= tag.index + tag[0].length) continue;
    if (isEscapedAt(markdown, tag.index) || !/^<\/?(?:details|summary)(?=[\s/>])/i.test(tag[0]))
      continue;
    tags.push(tag);
  }
  const wrappers: Array<readonly [number, number]> = [];
  const open = new Map<string, number[]>();
  for (const tag of tags) {
    const name = /^<\/?(details|summary)/i.exec(tag[0])![1]!.toLowerCase();
    const stack = open.get(name) ?? [];
    if (tag[0].startsWith("</")) {
      const start = stack.pop();
      if (start !== undefined) wrappers.push([start, tag.index + tag[0].length]);
    } else if (!tag[0].endsWith("/>")) stack.push(tag.index);
    open.set(name, stack);
  }
  for (const stack of open.values())
    for (const start of stack) wrappers.push([start, markdown.length]);
  wrappers.sort(([a], [b]) => a - b);
  const unwrapped: Array<[number, number]> = [];
  let fenceIndex = 0;
  for (const [start, end] of wrappers) {
    while (fences[fenceIndex] && fences[fenceIndex]![0] < start) fenceIndex++;
    if (!fences[fenceIndex] || fences[fenceIndex]![0] >= end) continue;
    const last = unwrapped.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else unwrapped.push([start, end]);
  }
  let wrapperIndex = 0;
  // A raw HTML wrapper hides its fence until the first blank line in native.
  for (const tag of tags) {
    while (unwrapped[wrapperIndex] && unwrapped[wrapperIndex]![1] <= tag.index) wrapperIndex++;
    const range = unwrapped[wrapperIndex];
    if (!range || tag.index < range[0] || tag.index + tag[0].length > range[1]) continue;
    append(markdown.slice(cursor, tag.index));
    append(tag[0].match(/\r\n|[\r\n]/g)?.join(" ") ?? "");
    cursor = tag.index + tag[0].length;
  }
  if (cursor === 0) return markdown;
  append(markdown.slice(cursor));
  return result;
}

function embeddedLinkPrefix(markdown: string, kind: "video" | "file"): string {
  const used = new Set(
    [
      ...`${markdown}\n${decodeMarkdownDestination(markdown)}`.matchAll(
        new RegExp(`t3-${kind}:(\\d+):`, "g"),
      ),
    ].map((match) => match[1]),
  );
  let index = 0;
  while (used.has(String(index))) index++;
  return `t3-${kind}:${index}:`;
}

/** Keeps native image destinations associated with their authored callback identity. */
export const nativeMarkdownDocument = cached((markdown: string) => {
  const imageHrefByUrl = new Map<string, string>();
  const videoByAlias = new Map<string, MarkdownImage>();
  const fileHrefByAlias = new Map<string, string>();
  const embeddedLinks: Array<{ url: string; destination: string; preserveLabel?: true }> = [];
  let videoPrefix: string | undefined;
  let filePrefix: string | undefined;
  const imageUrlByHref = new Map<string, string>();
  const serializedHrefByUrl = new Map<string, string>();
  const rewritten = multilineFileLinks(nativeHtmlFenceSource(splitLeadingBom(markdown)[1]));
  const tableSource = rewriteImageUrls(
    rewritten.markdown,
    new Map(),
    true,
    (href, url, markdownUrl) => {
      if (!imageHrefByUrl.has(url)) imageHrefByUrl.set(url, href);
      if (!serializedHrefByUrl.has(markdownUrl)) serializedHrefByUrl.set(markdownUrl, href);
      if (!imageUrlByHref.has(href)) imageUrlByHref.set(href, url);
    },
    (url, image) => {
      videoPrefix ??= embeddedLinkPrefix(markdown, "video");
      const alias = `${videoPrefix}${videoByAlias.size}`;
      embeddedLinks.push({ url: alias, destination: url });
      videoByAlias.set(alias, { ...image, url });
      return alias;
    },
    (href) => {
      filePrefix ??= embeddedLinkPrefix(markdown, "file");
      const alias = `${filePrefix}${fileHrefByAlias.size}`;
      fileHrefByAlias.set(alias, href);
      embeddedLinks.push({ url: alias, destination: href, preserveLabel: true });
      return alias;
    },
  );
  for (const [url, href] of serializedHrefByUrl)
    if (!imageHrefByUrl.has(url)) imageHrefByUrl.set(url, href);
  return {
    text: markdownWithTableBreaks(tableSource),
    tableSource,
    lineBySourceLine: rewritten.lineBySourceLine,
    imageHrefByUrl,
    imageUrlByHref,
    videoByAlias,
    fileHrefByAlias,
    embeddedLinksJson: embeddedLinks.length === 0 ? "" : JSON.stringify(embeddedLinks),
  };
});

/** Both visible and prewarmed documents need paragraph starts for md4c tables. */
export const markdownForNativeRendering = (markdown: string): string =>
  nativeMarkdownDocument(markdown).text;

/** Destinations and inline code spans the renderer links, as it will see their URLs. */
function linkUrls(markdown: string): ReadonlySet<string> {
  const prepared = markdownWithMultilineFileLinks(markdown);
  const urls = new Set<string>();
  if (prepared.includes("]("))
    for (const href of extractMarkdownLinkHrefs(prepared)) urls.add(href);
  if (prepared.includes("`")) {
    for (const span of extractInlineCodeSpans(prepared)) {
      if (isInlineCodeFileLink(span)) urls.add(span);
    }
  }
  return urls;
}

/** The URLs of the document's markdown links and linked inline code spans. */
export const markdownLinkUrls = cached(linkUrls);

const fileLinksByColor = new Map<string, (markdown: string) => string>();

/**
 * The document's file links as pills of their file name and icon, like apps/mobile's
 * useEnrichedLinkVariants: the per-document `linksJson` of the native view. Source control host
 * links are style-wide variants (markdownStyle.ts), so they need nothing here.
 */
export function markdownLinksJson(markdown: string, fileColor: string): string {
  let compute = fileLinksByColor.get(fileColor);
  if (compute === undefined) {
    compute = cached((text) => {
      const entries: MarkdownLinkEntry[] = [];
      for (const url of markdownLinkUrls(text)) {
        const href = normalizeMarkdownLinkDestination(url);
        const target =
          SCHEME.test(href) && !/^file:/i.test(href) ? null : parseMarkdownFileLink(href);
        if (target === null) continue;
        entries.push({
          url,
          color: fileColor,
          icon: `file-icons/pierre_${resolveMarkdownFileIcon(target.path)}.png`,
          pill: markdownLinkPill(fileLinkLabel(target, new Map())),
        });
      }
      return entries.length === 0 ? "" : JSON.stringify(entries);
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

// A backtick fence's info string can't hold backticks, else the line is an inline code span.
const FENCE = /^ {0,3}((?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(?:(`{3,})(?=[^`]*$)|(~{3,}))/;
const CLOSING_FENCE = /^( *)(`{3,}|~{3,})[ \t]*$/;
const BLOCK_PREFIX = /^(?: {4,}|\t|[ \t]{0,3}(?:>|[-*+] |\d+[.)] |#{1,6}(?: |$)|\|))/;
const HTML_IMG_OPEN = /<img(?=[\s/>])/iy;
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
  return label
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase();
}

function decodeHtmlAttr(value: string): string {
  return decodeMarkdownDestination(value.replaceAll("\\", "\\\\"));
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

function imageLabelEnds(text: string): ReadonlyMap<number, number> {
  const ends = new Map<number, number>();
  const stack: number[] = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "\\") index++;
    else if (char === "[") stack.push(index);
    else if (char === "]" && stack.length > 0) ends.set(stack.pop()!, index);
  }
  return ends;
}

/** Parses one `![alt](dest "title")` or `![alt][ref]` starting at `start` (where `text[start] === '!'`). */
function parseMarkdownImageAt(
  text: string,
  start: number,
  definitions: ReadonlyMap<string, string>,
  labelEnds: ReadonlyMap<number, number>,
): ParsedImageToken | null {
  if (text[start] !== "!" || text[start + 1] !== "[") return null;
  if (isEscapedAt(text, start)) return null;

  const altEnd = labelEnds.get(start + 1);
  if (altEnd === undefined) return null;
  let pos = altEnd + 1;
  const rawAlt = text.slice(start + 2, altEnd);
  const alt = unescapeMarkdownText(rawAlt);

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
      image: { alt, url },
    };
  }

  // Reference image: ![alt][ref] or ![alt][]
  if (definitions.size > 0 && text[pos] === "[") {
    const refStart = pos + 1;
    let refClose = refStart;
    while (refClose < text.length && text[refClose] !== "]" && text[refClose] !== "[") {
      refClose += text[refClose] === "\\" && refClose + 1 < text.length ? 2 : 1;
    }
    if (text[refClose] === "]") {
      const refRaw = text.slice(refStart, refClose);
      const key = normalizeRefLabel(refRaw.length > 0 ? refRaw : rawAlt);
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
      return null;
    }
  }

  // Shortcut reference image: ![label]
  if (definitions.size > 0) {
    const resolved = definitions.get(normalizeRefLabel(rawAlt));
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

/** Use the renderer's definitions so wrapped destinations and first-definition order agree. */
const collectReferenceDefinitions = cached(markdownReferenceDefinitionUrls);
const imageCodeRanges = cached(markdownCodeRanges);

function codeSkipper(markdown: string) {
  if (!/[`~\t<]| {4}|\]\(|\]:/.test(markdown)) return (position: number) => position;
  const ranges = imageCodeRanges(markdown);
  let index = 0;
  return (position: number) => {
    while (ranges[index] && ranges[index]![1] <= position) index += 1;
    const range = ranges[index];
    return range && range[0] <= position ? range[1] : position;
  };
}

function imageDestination(url: string | undefined) {
  return url
    ?.replace(/[\r\n]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/[<>|]/g, encodeURIComponent);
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
  skipCode: (position: number) => number,
  lineStart: number,
): ReadonlyArray<LineImageToken> {
  const tokens: LineImageToken[] = [];
  const labelEnds = imageLabelEnds(line);
  let pos = 0;
  while (pos < line.length) {
    const codeEnd = skipCode(lineStart + pos);
    if (codeEnd > lineStart + pos) {
      pos = Math.min(line.length, codeEnd - lineStart);
      continue;
    }
    const ch = line[pos]!;
    // Skip linked images [![alt](img)](href): RN keeps linked images inline rather than block slots.
    if (ch === "[" && line[pos + 1] === "!" && line[pos + 2] === "[" && !isEscapedAt(line, pos)) {
      const inner = parseMarkdownImageAt(line, pos + 1, definitions, labelEnds);
      if (inner !== null && line[inner.end] === "]" && line[inner.end + 1] === "(") {
        const closeHref = line.indexOf(")", inner.end + 2);
        if (closeHref > inner.end + 1) {
          pos = closeHref + 1;
          continue;
        }
      }
    }
    if (ch === "!" && line[pos + 1] === "[") {
      const parsed = parseMarkdownImageAt(line, pos, definitions, labelEnds);
      if (parsed !== null) {
        tokens.push({ start: parsed.start, end: parsed.end, image: parsed.image });
        pos = parsed.end;
        continue;
      }
    }
    const tag = ch === "<" && !isEscapedAt(line, pos) ? htmlImgTagAt(line, pos) : null;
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
  skipCode: (position: number) => number,
  lineStart: number,
): { readonly prefix: string; readonly images: ReadonlyArray<MarkdownImage> } | null {
  if (!line.includes("![") && !/<img(?=[\s/>])/i.test(line)) return null;
  if (BLOCK_PREFIX.test(line)) return null;

  const tokens = findLineImages(line, definitions, skipCode, lineStart);
  if (tokens.length === 0) return null;

  // Ensure nothing non-whitespace (other than a trailing Markdown hard-break `\`) follows the last image.
  const tail = line.slice(tokens.at(-1)!.end);
  if (!/^[ \t]*\\?[ \t]*$/.test(tail)) return null;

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

/**
 * The document split around block & trailing images outside code, the ones apps/mobile draws
 * with its own image renderer (left aligned, at most 480 pt, tappable). One part when none.
 */
export const markdownParts = cached((markdown: string): ReadonlyArray<MarkdownPart> => {
  if (!markdown.includes("![") && !/<img(?=[\s/>])/i.test(markdown)) {
    return [{ kind: "markdown", line: 0, text: markdown }];
  }
  const rawLines = markdown.split(/\r\n|[\r\n]/);
  const definitions = markdown.includes("]:")
    ? collectReferenceDefinitions(markdown)
    : new Map<string, string>();
  const rewritten = nativeMarkdownDocument(markdown);
  const tableLines = markdownTableLineRanges(rewritten.tableSource);
  let tableIndex = 0;
  const parts: MarkdownPart[] = [];
  let lines: string[] = [];
  let start = 0;
  const skipCode = codeSkipper(markdown);
  let offset = 0;
  let retainedTableReferences = false;
  const retainedTables: number[] = [];
  const flush = () => {
    const text = lines.join("\n");
    if (text.trim().length > 0) {
      if (retainedTableReferences) retainedTables.push(parts.length);
      parts.push({ kind: "markdown", line: start, text });
    }
    lines = [];
    retainedTableReferences = false;
  };
  for (const [index, line] of rawLines.entries()) {
    const lineStart = offset;
    offset +=
      line.length +
      (markdown[offset + line.length] === "\r" && markdown[offset + line.length + 1] === "\n"
        ? 2
        : 1);
    if (lines.length === 0) start = index;
    const tableLine = rewritten.lineBySourceLine?.[index] ?? index;
    while (tableIndex < tableLines.length && tableLines[tableIndex]![1] < tableLine)
      tableIndex += 1;
    if (tableLines[tableIndex] && tableLines[tableIndex]![0] <= tableLine) {
      retainedTableReferences ||= line.includes("[");
      lines.push(line);
      continue;
    }
    const split = splitParagraphLineImages(line, definitions, skipCode, lineStart);
    if (split !== null) {
      if (split.prefix.length > 0) lines.push(split.prefix);
      flush();
      for (const [slot, image] of split.images.entries()) {
        parts.push({ kind: "image", line: index, ...(slot > 0 ? { slot } : {}), image });
      }
      continue;
    }
    lines.push(line);
  }
  flush();
  if (parts.length === 1) return parts;
  const fragments = retainedTables.map((index) =>
    parts[index]?.kind === "markdown" ? parts[index].text : "",
  );
  const references = markdownReferenceDefinitionsForFragments(markdown, fragments);
  for (const [index, partIndex] of retainedTables.entries()) {
    const part = parts[partIndex];
    if (part?.kind !== "markdown" || references[index]!.length === 0) continue;
    const [bom, text] = splitLeadingBom(part.text);
    parts[partIndex] = { ...part, text: `${bom}${references[index]!.join("\n")}\n\n${text}` };
  }
  return parts;
});

/**
 * Extracts inline markdown image destinations that remained inside a markdown text part
 * (e.g. inside bullet lists, blockquotes, tables, or mid-sentence prose), outside fenced code.
 */
export function extractInlineMarkdownImages(markdown: string): ReadonlyArray<MarkdownImage> {
  if (!markdown.includes("![") && !/<img(?=[\s/>])/i.test(markdown)) return [];
  const rawLines = markdown.split(/\r\n|[\r\n]/);
  const definitions = markdown.includes("]:")
    ? collectReferenceDefinitions(markdown)
    : new Map<string, string>();
  const images: MarkdownImage[] = [];
  const seen = new Set<string>();
  const skipCode = codeSkipper(markdown);
  let offset = 0;
  for (const line of rawLines) {
    const lineStart = offset;
    offset +=
      line.length +
      (markdown[offset + line.length] === "\r" && markdown[offset + line.length + 1] === "\n"
        ? 2
        : 1);
    for (const token of findLineImages(line, definitions, skipCode, lineStart)) {
      if (!seen.has(token.image.url)) {
        seen.add(token.image.url);
        images.push(token.image);
      }
    }
  }
  return images;
}

export function extractInlineMarkdownImageUrls(markdown: string): ReadonlyArray<string> {
  return extractInlineMarkdownImages(markdown).map((image) => image.url);
}

/**
 * Rewrites inline markdown image destinations inside a markdown text part using `replacements`
 * (e.g. substituting local host paths in lists/tables/blockquotes with signed server asset URLs).
 */
export function rewriteInlineMarkdownImageUrls(
  markdown: string,
  replacements: ReadonlyMap<string, string>,
  onRewrittenImage?: (href: string, renderedUrl: string, markdownUrl: string) => void,
): string {
  return rewriteImageUrls(markdown, replacements, false, onRewrittenImage);
}

function fileImageLabel(url: string, alt: string): string | undefined {
  const file = parseMarkdownFileLink(url);
  if (file === null) return undefined;
  const basename = fileBasename(file.path);
  const extension = /\.[^./\\]+$/.exec(basename)?.[0];
  return file.line !== undefined ||
    (extension !== undefined && mediaMimeTypeFromExtension(extension) === null)
    ? alt || basename
    : undefined;
}

function rewriteImageUrls(
  markdown: string,
  replacements: ReadonlyMap<string, string>,
  normalizeForNative: boolean,
  onRewrittenImage?: (href: string, renderedUrl: string, markdownUrl: string) => void,
  onRewrittenVideo?: (url: string, image: MarkdownImage, markdownUrl: string) => string,
  onRewrittenFile?: (href: string) => string,
): string {
  const hasHtmlImage = /<img(?=[\s/>])/i.test(markdown);
  if (
    (!normalizeForNative && replacements.size === 0) ||
    (!markdown.includes("![") && !hasHtmlImage)
  ) {
    return markdown;
  }
  const rawLines = markdown.split(/\r\n|[\r\n]/);
  const definitions = markdown.includes("]:")
    ? collectReferenceDefinitions(markdown)
    : new Map<string, string>();
  let changed = false;
  const skipCode = codeSkipper(markdown);
  let linkLabels: ReadonlyArray<readonly [number, number]> | undefined;
  let linkIndex = 0;
  const inLinkLabel = (position: number) => {
    linkLabels ??= markdownLinkLabelRanges(markdown);
    while (linkLabels[linkIndex] && linkLabels[linkIndex]![1] <= position) linkIndex++;
    const link = linkLabels[linkIndex];
    return link !== undefined && position >= link[0];
  };
  const imageLink = (prefix: string, label: string, destination: string) => {
    const escaped =
      prefix.endsWith("!") && !isEscapedAt(prefix, prefix.length - 1)
        ? `${prefix.slice(0, -1)}\\!`
        : prefix;
    return `${escaped}[${label}](<${destination}>)`;
  };
  let offset = 0;
  const rewritten = rawLines.map((line) => {
    const lineStart = offset;
    offset +=
      line.length +
      (markdown[offset + line.length] === "\r" && markdown[offset + line.length + 1] === "\n"
        ? 2
        : 1);
    if (!line.includes("![") && !/<img(?=[\s/>])/i.test(line)) return line;

    const labelEnds = imageLabelEnds(line);
    let out = "";
    let cursor = 0;
    let pos = 0;
    while (pos < line.length) {
      const codeEnd = skipCode(lineStart + pos);
      if (codeEnd > lineStart + pos) {
        pos = Math.min(line.length, codeEnd - lineStart);
        continue;
      }
      const ch = line[pos]!;
      if (ch === "!" && line[pos + 1] === "[") {
        const parsed = parseMarkdownImageAt(line, pos, definitions, labelEnds);
        if (parsed !== null) {
          const decodedUrl =
            parsed.destStart < 0
              ? parsed.image.url
              : isWindowsAbsolutePath(parsed.image.url)
                ? decodeHtmlAttr(parsed.image.url)
                : decodeMarkdownDestination(parsed.image.url);
          const nativeUrl = decodedUrl.startsWith("//") ? `https:${decodedUrl}` : decodedUrl;
          const fileLabel = normalizeForNative
            ? fileImageLabel(decodedUrl, parsed.image.alt)
            : undefined;
          if (
            normalizeForNative &&
            (fileLabel !== undefined || mediaMimeType(nativeUrl)?.startsWith("video/"))
          ) {
            const label = (fileLabel ?? (parsed.image.alt || "▶"))
              .replace(/\r\n|[\r\n]/g, " ")
              .replace(/[\\[\]|]/g, "\\$&");
            out += line.slice(cursor, parsed.start);
            if (inLinkLabel(lineStart + parsed.start)) out += label;
            else {
              const destination = imageDestination(nativeUrl.replaceAll("\\", "\\\\"))!;
              const target =
                fileLabel === undefined
                  ? (onRewrittenVideo?.(
                      decodeMarkdownDestination(destination),
                      parsed.image,
                      destination,
                    ) ?? destination)
                  : (onRewrittenFile?.(nativeUrl) ?? destination);
              out = imageLink(out, label, target);
            }
            cursor = parsed.end;
            pos = parsed.end;
            changed = true;
            continue;
          }
          const replacement = imageDestination(
            replacements.get(parsed.image.url) ??
              (normalizeForNative &&
              (parsed.destStart < 0 || nativeUrl !== parsed.image.url || /[()]/.test(nativeUrl))
                ? nativeUrl.replaceAll("\\", "\\\\")
                : undefined),
          );
          if (normalizeForNative || replacement !== undefined) {
            const destination = replacement ?? parsed.image.url;
            onRewrittenImage?.(
              parsed.image.url,
              decodeMarkdownDestination(destination),
              destination,
            );
          }
          if (replacement !== undefined) {
            changed = true;
            if (parsed.destStart >= 0 && parsed.destEnd >= parsed.destStart) {
              out += line.slice(cursor, parsed.destStart);
              out += parsed.angled ? replacement : `<${replacement}>`;
              cursor = parsed.destEnd;
            } else {
              const escapedAlt = parsed.image.alt.replace(/[\\[\]|]/g, "\\$&");
              out += line.slice(cursor, parsed.start);
              out += `![${escapedAlt}](<${replacement}>)`;
              cursor = parsed.end;
            }
          }
          pos = parsed.end;
          continue;
        }
      }
      const tag = ch === "<" && !isEscapedAt(line, pos) ? htmlImgTagAt(line, pos) : null;
      if (tag !== null) {
        const parsed = parseHtmlImgTag(tag);
        const nativeUrl = parsed?.url.startsWith("//") ? `https:${parsed.url}` : parsed?.url;
        const replacement = imageDestination(
          parsed
            ? (replacements.get(parsed.url) ??
                (normalizeForNative ? nativeUrl?.replace(/\\/g, "\\\\") : undefined))
            : undefined,
        );
        if (parsed !== null && replacement !== undefined) {
          changed = true;
          const fileLabel = normalizeForNative ? fileImageLabel(parsed.url, parsed.alt) : undefined;
          if (fileLabel === undefined)
            onRewrittenImage?.(parsed.url, decodeMarkdownDestination(replacement), replacement);
          const escapedAlt = (fileLabel ?? parsed.alt)
            .replace(/\r\n|[\r\n]/g, " ")
            .replace(/[\\[\]|]/g, "\\$&");
          out += line.slice(cursor, pos);
          const marker =
            normalizeForNative &&
            (fileLabel !== undefined || mediaMimeType(parsed.url)?.startsWith("video/"))
              ? ""
              : "!";
          if (marker === "" && inLinkLabel(lineStart + pos)) out += escapedAlt || "▶";
          else {
            const target =
              marker === "" && fileLabel === undefined
                ? (onRewrittenVideo?.(nativeUrl!, parsed, replacement) ?? replacement)
                : fileLabel === undefined
                  ? replacement
                  : (onRewrittenFile?.(nativeUrl!) ?? replacement);
            out =
              marker === ""
                ? imageLink(out, escapedAlt || "▶", target)
                : `${out}![${escapedAlt}](<${target}>)`;
          }
          cursor = pos + tag.length;
        }
        pos += tag.length;
        continue;
      }
      pos += 1;
    }
    if (cursor === 0) return line;
    return out + line.slice(cursor);
  });
  return changed ? rewritten.join("\n") : markdown;
}
