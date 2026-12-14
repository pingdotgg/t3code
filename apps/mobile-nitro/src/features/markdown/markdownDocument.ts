import { mediaMimeType, mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { fileBasename, isWindowsAbsolutePath } from "@t3tools/shared/path";
import {
  markdownCodeRanges,
  markdownInlineCodeRanges,
  markdownLinkLabelRanges,
  markdownHtmlTags,
  markdownHtmlFenceRanges,
  markdownReferenceDefinitionUrls,
  markdownReferenceDefinitionsForFragments,
  splitLeadingBom,
  markdownTableLineRanges,
  markdownWithTableBreaks,
} from "@t3tools/shared/markdownNativeDocument";
import { fileLinkLabel } from "@t3tools/shared/fileLinks";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import {
  decodeMarkdownString as decodeMarkdownDestination,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  inlineCodeFileLinkRegexFor,
  isInlineCodeFileLink,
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

/**
 * Rewrites multiline inline code spans containing file paths (e.g. paths wrapped across lines or
 * inside blockquotes) into explicit Markdown links so native renderers link them whole.
 * Skips scanning single-line or backtick-free strings.
 */
function computeMultilineFileLinks(markdown: string, fileLink: RegExp) {
  if (!markdown.includes("`") || (!markdown.includes("\n") && !markdown.includes("\r"))) {
    return { markdown, lineBySourceLine: null };
  }
  const collapsedRanges: Array<readonly [number, number]> = [];
  let out = "";
  let cursor = 0;
  let lastEnd = 0;
  for (const [tickStart, spanEnd] of markdownInlineCodeRanges(markdown)) {
    if (tickStart < lastEnd || markdown[tickStart] !== "`") continue;
    let ticks = 1;
    while (markdown[tickStart + ticks] === "`") ticks++;
    if (
      spanEnd - tickStart < ticks * 2 ||
      markdown.slice(spanEnd - ticks, spanEnd) !== "`".repeat(ticks)
    )
      continue;
    const raw = markdown.slice(tickStart + ticks, spanEnd - ticks);
    if (/[\r\n]/.test(raw)) {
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
        collapsedRanges.push([tickStart, spanEnd]);
      }
    }
    lastEnd = spanEnd;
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
}

function cachedByFileLink<T>(compute: (markdown: string, fileLink: RegExp) => T) {
  const caches = new Map<RegExp, (markdown: string) => T>();
  return (markdown: string, fileLink: RegExp): T => {
    let lookup = caches.get(fileLink);
    if (lookup === undefined) {
      lookup = cached((source) => compute(source, fileLink));
      caches.set(fileLink, lookup);
    }
    return lookup(markdown);
  };
}

const multilineFileLinks = cachedByFileLink(computeMultilineFileLinks);

export const markdownWithMultilineFileLinks = (markdown: string, windowsDrivePaths?: boolean) =>
  multilineFileLinks(markdown, inlineCodeFileLinkRegexFor(windowsDrivePaths)).markdown;

function nativeHtmlFenceSource(markdown: string) {
  if (!/<(?:details|summary)(?=[\s/>])/i.test(markdown) || !/`{3}|~{3}/.test(markdown))
    return { markdown, lineBySourceLine: null };
  const fences = markdownHtmlFenceRanges(markdown);
  if (fences.length === 0) return { markdown, lineBySourceLine: null };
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
  const wrappers: Array<readonly [number, number, number]> = [];
  const open = new Map<string, number[]>();
  for (const tag of tags) {
    const name = /^<\/?(details|summary)/i.exec(tag[0])![1]!.toLowerCase();
    const stack = open.get(name) ?? [];
    if (tag[0].startsWith("</")) {
      const start = stack.pop();
      if (start !== undefined) wrappers.push([start, tag.index + tag[0].length, tag.index]);
    } else if (!tag[0].endsWith("/>")) stack.push(tag.index);
    open.set(name, stack);
  }
  for (const stack of open.values())
    for (const start of stack) wrappers.push([start, markdown.length, -1]);
  wrappers.sort(([a], [b]) => a - b);
  const unwrapped = new Set<number>();
  const exposed: Array<[number, number]> = [];
  let fenceIndex = 0;
  for (const [start, end, close] of wrappers) {
    while (fences[fenceIndex] && fences[fenceIndex]![0] < start) fenceIndex++;
    if (!fences[fenceIndex] || fences[fenceIndex]![0] >= end) continue;
    const previous = exposed.at(-1);
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else exposed.push([start, end]);
    unwrapped.add(start);
    if (close >= 0) unwrapped.add(close);
  }
  const endings = [...markdown.matchAll(/\r\n|[\r\n]/g)];
  const lineStarts = [0, ...endings.map((ending) => ending.index + ending[0].length)];
  const preservedEnds = wrappers
    .filter(([start, , close]) => close >= 0 && !unwrapped.has(start))
    .map(([, end]) => end)
    .sort((a, b) => a - b);
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const inserted = new Set<number>();
  let lineIndex = 0;
  let exposedIndex = 0;
  let preservedIndex = 0;
  let previousPreserved = -1;
  for (const [start] of fences) {
    while (lineStarts[lineIndex + 1] !== undefined && lineStarts[lineIndex + 1]! <= start)
      lineIndex++;
    while (exposed[exposedIndex] && exposed[exposedIndex]![1] <= start) exposedIndex++;
    while (preservedEnds[preservedIndex] !== undefined && preservedEnds[preservedIndex]! <= start)
      previousPreserved = preservedEnds[preservedIndex++]!;
    const range = exposed[exposedIndex];
    if (!range || start < range[0] || previousPreserved <= range[0]) continue;
    const at = lineStarts[lineIndex]!;
    const quote = /^(?:[ \t]*>[ \t]?)+/.exec(markdown.slice(at, start))?.[0] ?? "";
    if (!inserted.has(at))
      edits.push({
        start: at,
        end: at,
        content: quote + (endings[lineIndex]?.[0] ?? endings.at(-1)?.[0] ?? "\n"),
      });
    inserted.add(at);
  }
  for (const tag of tags) {
    if (unwrapped.has(tag.index))
      edits.push({
        start: tag.index,
        end: tag.index + tag[0].length,
        content: tag[0].match(/\r\n|[\r\n]/g)?.join(" ") ?? "",
      });
  }
  if (edits.length === 0) return { markdown, lineBySourceLine: null };
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    append(markdown.slice(cursor, edit.start));
    append(edit.content);
    cursor = edit.end;
  }
  append(markdown.slice(cursor));
  // A preserved HTML block needs a blank before the exposed fence; keep authored line coordinates.
  let added = 0;
  const lineBySourceLine =
    inserted.size === 0
      ? null
      : lineStarts.map((start, index) => {
          if (inserted.has(start)) added++;
          return index + added;
        });
  return { markdown: result, lineBySourceLine };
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
const preparedNativeMarkdown = cachedByFileLink((markdown: string, fileLink) => {
  const imageHrefByUrl = new Map<string, string>();
  const canonicalImageHrefByUrl = new Map<string, string>();
  const videoByAlias = new Map<string, MarkdownImage>();
  const fileHrefByAlias = new Map<string, string>();
  const embeddedLinks: Array<{ url: string; destination: string; preserveLabel?: true }> = [];
  let videoPrefix: string | undefined;
  let filePrefix: string | undefined;
  const imageUrlByHref = new Map<string, string>();
  const serializedHrefByUrl = new Map<string, string>();
  const html = nativeHtmlFenceSource(splitLeadingBom(markdown)[1]);
  const rewritten = multilineFileLinks(html.markdown, fileLink);
  const lineBySourceLine =
    html.lineBySourceLine?.map((line) => rewritten.lineBySourceLine?.[line] ?? line) ??
    rewritten.lineBySourceLine;
  const tableSource = rewriteImageUrls(
    rewritten.markdown,
    new Map(),
    true,
    (href, url, markdownUrl, canonicalHref) => {
      if (!imageHrefByUrl.has(url)) imageHrefByUrl.set(url, href);
      if (!serializedHrefByUrl.has(markdownUrl)) serializedHrefByUrl.set(markdownUrl, href);
      if (!canonicalImageHrefByUrl.has(url)) canonicalImageHrefByUrl.set(url, canonicalHref);
      if (!imageUrlByHref.has(canonicalHref)) imageUrlByHref.set(canonicalHref, url);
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
    lineBySourceLine,
    imageHrefByUrl,
    canonicalImageHrefByUrl,
    imageUrlByHref,
    videoByAlias,
    fileHrefByAlias,
    embeddedLinksJson: embeddedLinks.length === 0 ? "" : JSON.stringify(embeddedLinks),
  };
});

export function nativeMarkdownDocument(markdown: string, windowsDrivePaths?: boolean) {
  return preparedNativeMarkdown(markdown, inlineCodeFileLinkRegexFor(windowsDrivePaths));
}

/** Both visible and prewarmed documents need paragraph starts for md4c tables. */
export const markdownForNativeRendering = (markdown: string): string =>
  nativeMarkdownDocument(markdown).text;

/** Destinations and inline code spans the renderer links, as it will see their URLs. */
function linkUrls(markdown: string, fileLink: RegExp): ReadonlySet<string> {
  const prepared = multilineFileLinks(markdown, fileLink).markdown;
  const urls = new Set<string>();
  if (prepared.includes("]("))
    for (const href of extractMarkdownLinkHrefs(prepared)) urls.add(href);
  if (prepared.includes("`")) {
    for (const span of extractInlineCodeSpans(prepared)) {
      if (isInlineCodeFileLink(span, fileLink)) urls.add(span);
    }
  }
  return urls;
}

/** The URLs of the document's markdown links and linked inline code spans. */
const writtenLinkUrls = cachedByFileLink(linkUrls);
export const markdownLinkUrls = cached((markdown) => {
  const urls = new Set(writtenLinkUrls(markdown, inlineCodeFileLinkRegexFor(undefined)));
  for (const video of nativeMarkdownDocument(markdown).videoByAlias.values()) urls.add(video.url);
  return urls;
});

const fileLinksByColor = new Map<string, (markdown: string, fileLink: RegExp) => string>();

/**
 * The document's file links as pills of their file name and icon, like apps/mobile's
 * useEnrichedLinkVariants: the per-document `linksJson` of the native view. Source control host
 * links are style-wide variants (markdownStyle.ts), so they need nothing here.
 */
export function markdownLinksJson(
  markdown: string,
  fileColor: string,
  windowsDrivePaths?: boolean,
): string {
  let compute = fileLinksByColor.get(fileColor);
  if (compute === undefined) {
    compute = cachedByFileLink((text, fileLink) => {
      const entries: MarkdownLinkEntry[] = [];
      for (const url of writtenLinkUrls(text, fileLink)) {
        const href = normalizeMarkdownLinkDestination(url);
        const target =
          SCHEME.test(href) && !/^(?:file|sandbox):/i.test(href)
            ? null
            : parseMarkdownFileLink(href);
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
  return compute(markdown, inlineCodeFileLinkRegexFor(windowsDrivePaths));
}

export interface MarkdownImage {
  readonly url: string;
  readonly alt: string;
}

/** `line` is where the part starts in the document, which keys it. */
export type MarkdownPart =
  | {
      readonly kind: "markdown";
      readonly line: number;
      readonly text: string;
      readonly imageHrefByUrl?: ReadonlyMap<string, string>;
      readonly images?: ReadonlyArray<MarkdownImage>;
    }
  | {
      readonly kind: "image";
      readonly line: number;
      readonly slot?: number;
      readonly image: MarkdownImage;
    };

const BLOCK_PREFIX = /^(?: {4,}|\t|[ \t]{0,3}(?:>|[-*+] |\d+[.)] |#{1,6}(?: |$)|\|))/;
const HTML_ATTR = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/y;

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

function parseHtmlImgTag(tag: string): MarkdownImage | null {
  let src: string | null = null;
  let alt = "";
  let cursor = 4;
  while (cursor < tag.length) {
    while (cursor < tag.length && /\s/.test(tag[cursor]!)) cursor += 1;
    if (cursor >= tag.length || tag[cursor] === ">") break;
    HTML_ATTR.lastIndex = cursor;
    const match = HTML_ATTR.exec(tag);
    if (!match) {
      while (cursor < tag.length && !/[\s>]/.test(tag[cursor]!)) cursor += 1;
      continue;
    }
    cursor = HTML_ATTR.lastIndex;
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
  readonly title?: readonly [start: number, end: number];
  readonly image: MarkdownImage;
}

function imageLabelEnds(text: string) {
  const ends = new Map<number, { end: number; nested: boolean }>();
  const stack: Array<{ start: number; nested: boolean }> = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "\\") index++;
    else if (char === "[") {
      const parent = stack[stack.length - 1];
      if (parent) parent.nested = true;
      stack.push({ start: index, nested: false });
    } else if (char === "]" && stack.length > 0) {
      const label = stack.pop()!;
      ends.set(label.start, { end: index, nested: label.nested });
    }
  }
  return ends;
}

function imageLineIndex(text: string) {
  const size = text.includes("![") ? text.length : 0;
  const escaped = new Uint8Array(size);
  const parenEnds = new Uint32Array(size);
  const bareEnds = new Uint32Array(size + 1);
  const parens: number[] = [];
  const spaces = new Map<number, number>();
  const closers = new Map<string, number[]>();
  for (let at = 0; at < size; at++) {
    const char = text[at]!;
    if (char === "\\" && at + 1 < size) {
      escaped[++at] = 1;
      continue;
    }
    if (char === " " || char === "\t") {
      const start = at;
      while (at + 1 < size && (text[at + 1] === " " || text[at + 1] === "\t")) at++;
      spaces.set(start, at + 1);
      parens.length = 0;
      continue;
    }
    if (char === "(") parens.push(at);
    else if (char === ")" && parens.length > 0) parenEnds[parens.pop()!] = at + 1;
    if (char === ">" || char === ")" || char === '"' || char === "'") {
      const positions = closers.get(char) ?? [];
      positions.push(at);
      closers.set(char, positions);
    }
  }
  let runEnd = size;
  bareEnds[size] = size;
  for (let at = size - 1; at >= 0; at--) {
    const char = text[at]!;
    if (escaped[at]) bareEnds[at] = bareEnds[at + 1]!;
    else if (char === "\\" && at + 1 < size) bareEnds[at] = bareEnds[at + 2]!;
    else if (char === " " || char === "\t" || char === ")") {
      bareEnds[at] = at;
      if (char !== ")") runEnd = at;
    } else if (char === "(") bareEnds[at] = parenEnds[at] ? bareEnds[parenEnds[at]!]! : runEnd;
    else bareEnds[at] = bareEnds[at + 1]!;
  }
  const nextClose = (char: string, start: number) => {
    const positions = closers.get(char) ?? [];
    let low = 0;
    let high = positions.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (positions[middle]! < start) low = middle + 1;
      else high = middle;
    }
    return positions[low];
  };
  const html = new Map<number, string>();
  if (/<img(?=[\s/>])/i.test(text))
    for (const tag of markdownHtmlTags(text))
      if (/^<img(?=[\s/>])/i.test(tag[0])) html.set(tag.index, tag[0]);
  return {
    labels: imageLabelEnds(size > 0 ? text : ""),
    bareEnds,
    nextClose,
    afterSpace: (at: number) => spaces.get(at) ?? at,
    html,
  };
}

/** Parses one `![alt](dest "title")` or `![alt][ref]` starting at `start` (where `text[start] === '!'`). */
function parseMarkdownImageAt(
  text: string,
  start: number,
  definitions: ReadonlyMap<string, string>,
  syntax: ReturnType<typeof imageLineIndex>,
): ParsedImageToken | null {
  if (text[start] !== "!" || text[start + 1] !== "[") return null;
  if (isEscapedAt(text, start)) return null;

  const label = syntax.labels.get(start + 1);
  if (label === undefined) return null;
  const altEnd = label.end;
  let pos = altEnd + 1;

  // Inline destination: ![alt](...)
  if (text[pos] === "(") {
    pos = syntax.afterSpace(pos + 1);
    if (pos >= text.length) return null;
    const angled = text[pos] === "<";
    const destStart = pos + (angled ? 1 : 0);
    const destEnd = angled ? syntax.nextClose(">", destStart) : syntax.bareEnds[pos];
    if (destEnd === undefined || destEnd <= destStart || destEnd >= text.length) return null;
    pos = syntax.afterSpace(destEnd + (angled ? 1 : 0));
    let title: ParsedImageToken["title"];
    if (text[pos] !== ")") {
      const quote = text[pos];
      const closeQuote = quote === '"' || quote === "'" ? quote : quote === "(" ? ")" : undefined;
      if (closeQuote === undefined) return null;
      const close = syntax.nextClose(closeQuote, pos + 1);
      if (close === undefined) return null;
      title = [pos + 1, close];
      pos = syntax.afterSpace(close + 1);
    }
    if (text[pos] !== ")") return null;
    const raw = text.slice(destStart, destEnd);
    const url = angled ? raw.trim() : raw;
    if (url.length === 0) return null;
    return {
      start,
      end: pos + 1,
      destStart,
      destEnd,
      angled,
      ...(title ? { title } : {}),
      image: { alt: unescapeMarkdownText(text.slice(start + 2, altEnd)), url },
    };
  }

  // Reference image: ![alt][ref] or ![alt][]
  if (definitions.size > 0 && text[pos] === "[") {
    const refStart = pos + 1;
    const ref = syntax.labels.get(pos);
    if (ref !== undefined && !ref.nested) {
      const refClose = ref.end;
      const refRaw = text.slice(refStart, refClose);
      if (refRaw.length === 0 && label.nested) return null;
      const key = normalizeRefLabel(refRaw.length > 0 ? refRaw : text.slice(start + 2, altEnd));
      const resolved = definitions.get(key);
      if (resolved !== undefined) {
        return {
          start,
          end: refClose + 1,
          destStart: -1,
          destEnd: -1,
          angled: false,
          image: { alt: unescapeMarkdownText(text.slice(start + 2, altEnd)), url: resolved },
        };
      }
      return null;
    }
  }

  // Shortcut reference image: ![label]
  if (definitions.size > 0 && !label.nested) {
    const resolved = definitions.get(normalizeRefLabel(text.slice(start + 2, altEnd)));
    if (resolved !== undefined) {
      return {
        start,
        end: altEnd + 1,
        destStart: -1,
        destEnd: -1,
        angled: false,
        image: { alt: unescapeMarkdownText(text.slice(start + 2, altEnd)), url: resolved },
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
  canonical = false,
): ReadonlyArray<LineImageToken> {
  const tokens: LineImageToken[] = [];
  const syntax = imageLineIndex(line);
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
      const inner = parseMarkdownImageAt(line, pos + 1, definitions, syntax);
      if (inner !== null && line[inner.end] === "]" && line[inner.end + 1] === "(") {
        const closeHref = line.indexOf(")", inner.end + 2);
        if (closeHref > inner.end + 1) {
          pos = closeHref + 1;
          continue;
        }
      }
    }
    if (ch === "!" && line[pos + 1] === "[") {
      const parsed = parseMarkdownImageAt(line, pos, definitions, syntax);
      if (parsed !== null) {
        const image =
          canonical && parsed.destStart >= 0
            ? {
                ...parsed.image,
                url: isWindowsAbsolutePath(parsed.image.url)
                  ? decodeHtmlAttr(parsed.image.url)
                  : decodeMarkdownDestination(parsed.image.url),
              }
            : parsed.image;
        tokens.push({ start: parsed.start, end: parsed.end, image });
        pos = parsed.end;
        continue;
      }
    }
    const tag = ch === "<" && !isEscapedAt(line, pos) ? (syntax.html.get(pos) ?? null) : null;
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

  const tokens = findLineImages(line, definitions, skipCode, lineStart, true);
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
const splitMarkdownParts = cachedByFileLink((markdown, fileLink): ReadonlyArray<MarkdownPart> => {
  if (!markdown.includes("![") && !/<img(?=[\s/>])/i.test(markdown)) {
    return [{ kind: "markdown", line: 0, text: markdown }];
  }
  const rawLines = markdown.split(/\r\n|[\r\n]/);
  const definitions = markdown.includes("]:")
    ? collectReferenceDefinitions(markdown)
    : new Map<string, string>();
  const rewritten = preparedNativeMarkdown(markdown, fileLink);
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
  if (parts.length === 1 || retainedTables.length === 0) return parts;
  const fragments = retainedTables.map((index) =>
    parts[index]?.kind === "markdown" ? parts[index].text : "",
  );
  const references = markdownReferenceDefinitionsForFragments(markdown, fragments);
  const nativeDefinitions = markdownReferenceDefinitionUrls(markdown, false);
  const hiddenImageUrls = new Map(
    [...definitions]
      .filter(([label, url]) => nativeDefinitions.get(label) !== url)
      .map(([, url]) => [url, isWindowsAbsolutePath(url) ? url : url.replaceAll("\\", "\\\\")]),
  );
  for (const [index, partIndex] of retainedTables.entries()) {
    const part = parts[partIndex];
    if (part?.kind !== "markdown") continue;
    const imageHrefByUrl = new Map<string, string>();
    const images =
      hiddenImageUrls.size > 0
        ? extractInlineMarkdownImages(part.text, definitions, true)
        : undefined;
    const [bom, text] = splitLeadingBom(
      rewriteImageUrls(
        part.text,
        hiddenImageUrls,
        false,
        (href, rendered) => {
          imageHrefByUrl.set(rendered, href);
        },
        undefined,
        undefined,
        definitions,
        true,
      ),
    );
    const prefix = references[index]!.length === 0 ? "" : `${references[index]!.join("\n")}\n\n`;
    parts[partIndex] = {
      ...part,
      text: `${bom}${prefix}${text}`,
      ...(imageHrefByUrl.size > 0 ? { imageHrefByUrl } : {}),
      ...(images !== undefined ? { images } : {}),
    };
  }
  return parts;
});

export const markdownParts = (markdown: string, windowsDrivePaths?: boolean) =>
  splitMarkdownParts(markdown, inlineCodeFileLinkRegexFor(windowsDrivePaths));

/**
 * Extracts inline markdown image destinations that remained inside a markdown text part
 * (e.g. inside bullet lists, blockquotes, tables, or mid-sentence prose), outside fenced code.
 */
export function extractInlineMarkdownImages(
  markdown: string,
  referenceDefinitions?: ReadonlyMap<string, string>,
  canonical = false,
): ReadonlyArray<MarkdownImage> {
  if (!markdown.includes("![") && !/<img(?=[\s/>])/i.test(markdown)) return [];
  const rawLines = markdown.split(/\r\n|[\r\n]/);
  const definitions =
    referenceDefinitions ??
    (markdown.includes("]:") ? collectReferenceDefinitions(markdown) : new Map<string, string>());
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
    for (const token of findLineImages(line, definitions, skipCode, lineStart, canonical)) {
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
  onRewrittenImage?: (
    href: string,
    renderedUrl: string,
    markdownUrl: string,
    canonicalHref: string,
  ) => void,
): string {
  return rewriteImageUrls(markdown, replacements, false, onRewrittenImage);
}

function fileImageLabel(url: string, alt: string): string | undefined {
  const file = parseMarkdownFileLink(url);
  if (file === null) return undefined;
  const basename = fileBasename(file.path);
  const extension = /\.[^./\\]+$/.exec(basename)?.[0];
  return file.line !== undefined ||
    extension === undefined ||
    mediaMimeTypeFromExtension(extension) === null
    ? alt || basename
    : undefined;
}

function rewriteImageUrls(
  markdown: string,
  replacements: ReadonlyMap<string, string>,
  normalizeForNative: boolean,
  onRewrittenImage?: (
    href: string,
    renderedUrl: string,
    markdownUrl: string,
    canonicalHref: string,
  ) => void,
  onRewrittenVideo?: (url: string, image: MarkdownImage, markdownUrl: string) => string,
  onRewrittenFile?: (href: string) => string,
  referenceDefinitions?: ReadonlyMap<string, string>,
  referencesOnly = false,
): string {
  const hasHtmlImage = /<img(?=[\s/>])/i.test(markdown);
  if (
    (!normalizeForNative && replacements.size === 0) ||
    (!markdown.includes("![") && !hasHtmlImage)
  ) {
    return markdown;
  }
  const rawLines = markdown.split(/\r\n|[\r\n]/);
  const definitions =
    referenceDefinitions ??
    (markdown.includes("]:") ? collectReferenceDefinitions(markdown) : new Map<string, string>());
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

    const syntax = imageLineIndex(line);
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
        const parsed = parseMarkdownImageAt(line, pos, definitions, syntax);
        if (parsed !== null) {
          const decodedUrl =
            parsed.destStart < 0
              ? parsed.image.url
              : isWindowsAbsolutePath(parsed.image.url)
                ? decodeHtmlAttr(parsed.image.url)
                : decodeMarkdownDestination(parsed.image.url);
          const nativeUrl = decodedUrl.startsWith("//") ? `https:${decodedUrl}` : decodedUrl;
          if (referencesOnly && parsed.destStart >= 0) {
            onRewrittenImage?.(decodedUrl, nativeUrl, parsed.image.url, decodedUrl);
            pos = parsed.end;
            continue;
          }
          const fileLabel = normalizeForNative
            ? fileImageLabel(decodedUrl, parsed.image.alt)
            : undefined;
          const video = normalizeForNative && mediaMimeType(nativeUrl)?.startsWith("video/");
          const linked =
            (fileLabel !== undefined || video) && inLinkLabel(lineStart + parsed.start);
          if (fileLabel !== undefined || video) {
            const label = (fileLabel ?? (parsed.image.alt || fileBasename(nativeUrl) || "▶"))
              .replace(/\r\n|[\r\n]/g, " ")
              .replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, "\\$&");
            out += line.slice(cursor, parsed.start);
            if (linked) out += label;
            else {
              const destination = imageDestination(nativeUrl.replaceAll("\\", "\\\\"))!;
              const target =
                fileLabel === undefined
                  ? (onRewrittenVideo?.(nativeUrl, parsed.image, destination) ?? destination)
                  : (onRewrittenFile?.(nativeUrl) ?? destination);
              out = imageLink(out, label, target);
            }
            cursor = parsed.end;
            pos = parsed.end;
            changed = true;
            continue;
          }
          const label = syntax.labels.get(parsed.start + 1)!;
          if (normalizeForNative && parsed.destStart >= 0 && label.nested) {
            out += line.slice(cursor, parsed.start + 2);
            out += line
              .slice(parsed.start + 2, label.end)
              .replace(/\\.|[[\]]/g, (part) => (part.startsWith("\\") ? part : "\\" + part));
            cursor = label.end;
            changed = true;
          }
          const replacement = imageDestination(
            replacements.get(decodedUrl) ??
              (normalizeForNative &&
              (parsed.destStart < 0 || nativeUrl !== parsed.image.url || /[()|]/.test(nativeUrl))
                ? nativeUrl.replaceAll("\\", "\\\\")
                : undefined),
          );
          if (normalizeForNative || replacement !== undefined) {
            const destination = replacement ?? parsed.image.url;
            onRewrittenImage?.(
              normalizeForNative ? parsed.image.url : decodedUrl,
              isWindowsAbsolutePath(destination)
                ? decodeHtmlAttr(destination)
                : decodeMarkdownDestination(destination),
              destination,
              decodedUrl,
            );
          }
          if (replacement !== undefined) {
            changed = true;
            if (parsed.destStart >= 0 && parsed.destEnd >= parsed.destStart) {
              out += line.slice(cursor, parsed.destStart);
              out += parsed.angled ? replacement : `<${replacement}>`;
              cursor = parsed.destEnd;
            } else {
              const escapedAlt = parsed.image.alt.replace(
                /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g,
                "\\$&",
              );
              out += line.slice(cursor, parsed.start);
              out += `![${escapedAlt}](<${replacement}>)`;
              cursor = parsed.end;
            }
          }
          if (normalizeForNative && parsed.title !== undefined) {
            const [start, end] = parsed.title;
            const title = line.slice(start, end);
            const escaped = title.replace(/\\.|\|/g, (part) => (part === "|" ? "\\|" : part));
            if (escaped !== title) {
              out += line.slice(cursor, start) + escaped;
              cursor = end;
              changed = true;
            }
          }
          pos = parsed.end;
          continue;
        }
      }
      const tag = ch === "<" && !isEscapedAt(line, pos) ? (syntax.html.get(pos) ?? null) : null;
      if (tag !== null) {
        if (referencesOnly) {
          const image = parseHtmlImgTag(tag);
          if (image !== null)
            onRewrittenImage?.(
              image.url,
              image.url.startsWith("//") ? `https:${image.url}` : image.url,
              image.url,
              image.url,
            );
          pos += tag.length;
          continue;
        }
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
            onRewrittenImage?.(
              parsed.url,
              decodeMarkdownDestination(replacement),
              replacement,
              parsed.url,
            );
          const escapedAlt = (fileLabel ?? parsed.alt)
            .replace(/\r\n|[\r\n]/g, " ")
            .replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, "\\$&");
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
