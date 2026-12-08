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
  if (first === "") return second;
  if (second === "") return first;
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
 * Fast-paths single-line or backtick-free strings with zero allocations.
 */
export const markdownWithMultilineFileLinks = cached((markdown: string): string => {
  if (!markdown.includes("`") || (!markdown.includes("\n") && !markdown.includes("\r"))) {
    return markdown;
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
      pos = tickStart + ticks;
      continue;
    }
    const raw = markdown.slice(tickStart + ticks, close);
    const spanEnd = close + ticks;
    if (/[\r\n]/.test(raw) && !inFence(close)) {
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
      }
    }
    pos = spanEnd;
  }
  return cursor === 0 ? markdown : out + markdown.slice(cursor);
});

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

// A backtick fence's info string can't hold backticks, else the line is an inline code span.
const FENCE = /^ {0,3}((?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(?:(`{3,})(?=[^`]*$)|(~{3,}))/;
const CLOSING_FENCE = /^( *)(`{3,}|~{3,})[ \t]*$/;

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
