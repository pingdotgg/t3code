import { fileLinkLabel } from "@t3tools/shared/fileLinks";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import {
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  INLINE_CODE_FILE_LINK_REGEX,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";

// apps/mobile's useEnrichedLinkVariants pill geometry.
const PILL = { radius: 6, paddingHorizontal: 5, paddingVertical: 2 };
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

/** Destinations and inline code spans the renderer links, as it will see their URLs. */
function linkUrls(markdown: string): ReadonlySet<string> {
  const urls = new Set<string>();
  if (markdown.includes("]("))
    for (const href of extractMarkdownLinkHrefs(markdown)) urls.add(href);
  if (markdown.includes("`")) {
    for (const span of extractInlineCodeSpans(markdown)) {
      if (INLINE_CODE_FILE_LINK_REGEX.test(span)) urls.add(span);
    }
  }
  return urls;
}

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
      const entries = [];
      for (const url of linkUrls(text)) {
        const href = normalizeMarkdownLinkDestination(url);
        const target =
          SCHEME.test(href) && !/^file:/i.test(href) ? null : parseMarkdownFileLink(href);
        if (target === null) continue;
        entries.push({
          url,
          color: fileColor,
          icon: `file-icons/pierre_${resolveMarkdownFileIcon(target.path)}.png`,
          pill: { label: fileLinkLabel(target, new Map()), ...PILL },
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
  | { readonly kind: "image"; readonly line: number; readonly image: MarkdownImage };

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
// Unindented, so an image continuing a list item stays in its list.
const IMAGE_LINE = /^!\[((?:\\.|[^\]\\])*)\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)\s*$/;

/**
 * The document split around images alone on a line outside code, the ones apps/mobile draws
 * with its own image renderer (left aligned, at most 480 pt, tappable). One part when none.
 */
export const markdownParts = cached((markdown: string): ReadonlyArray<MarkdownPart> => {
  if (!markdown.includes("![")) return [{ kind: "markdown", line: 0, text: markdown }];
  const parts: MarkdownPart[] = [];
  let lines: string[] = [];
  let start = 0;
  let fence: string | null = null;
  const flush = () => {
    const text = lines.join("\n");
    if (text.trim().length > 0) parts.push({ kind: "markdown", line: start, text });
    lines = [];
  };
  for (const [index, line] of markdown.split("\n").entries()) {
    if (lines.length === 0) start = index;
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length)
        fence = null;
    } else if (marker !== undefined) {
      fence = marker;
    } else {
      const image = IMAGE_LINE.exec(line);
      if (image !== null) {
        flush();
        parts.push({
          kind: "image",
          line: index,
          image: { alt: image[1]!.replace(/\\(.)/g, "$1"), url: image[2] ?? image[3]! },
        });
        continue;
      }
    }
    lines.push(line);
  }
  flush();
  return parts;
});
