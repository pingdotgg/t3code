import { splitMarkdownStreamBlocks } from "@t3tools/shared/markdownStreamBlocks";
import {
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownHtmlTags,
  markdownWithFileEmbeds,
  markdownWithInlineFileLinks,
  markdownWithTableBreaks,
  markdownWithTextDirection,
} from "./markdownDocument";

const EMPTY_FILE_HREFS: ReadonlySet<string> = new Set();
const MAX_CACHED_STREAMS = 8;
const MAX_CACHED_SOURCE_CHARS = 512_000;

export interface NativeMarkdownOptions {
  readonly fileLink: RegExp;
  readonly math: boolean;
  readonly fileEmbedLabel?: ((href: string, standalone: boolean) => string | null) | undefined;
}

export interface PreparedNativeMarkdown {
  readonly markdown: string;
  readonly fileHrefs: ReadonlySet<string>;
}

interface CachedChunk {
  readonly source: string;
  readonly hasHtml: boolean;
  /** Filled once the whole reply takes the block path. */
  readonly prepared: PreparedNativeMarkdown | null;
}

interface StreamCacheEntry {
  readonly fileLink: RegExp;
  readonly math: boolean;
  readonly fileEmbedLabel: ((href: string, standalone: boolean) => string | null) | undefined;
  readonly source: string;
  readonly chunks: ReadonlyArray<CachedChunk>;
  readonly result: PreparedNativeMarkdown;
}

const streamCaches: Array<StreamCacheEntry> = [];
let cachedSourceChars = 0;

function saveStreamCache(replacedIndex: number, next: StreamCacheEntry) {
  if (replacedIndex !== -1) {
    cachedSourceChars -= streamCaches.splice(replacedIndex, 1)[0]!.source.length;
  }
  if (next.source.length > MAX_CACHED_SOURCE_CHARS) return;
  while (
    streamCaches.length >= MAX_CACHED_STREAMS ||
    cachedSourceChars + next.source.length > MAX_CACHED_SOURCE_CHARS
  ) {
    cachedSourceChars -= streamCaches.shift()!.source.length;
  }
  streamCaches.push(next);
  cachedSourceChars += next.source.length;
}

function sameConfig(entry: StreamCacheEntry, options: NativeMarkdownOptions): boolean {
  return (
    entry.fileLink === options.fileLink &&
    entry.math === options.math &&
    entry.fileEmbedLabel === options.fileEmbedLabel
  );
}

function findMatchingCache(markdown: string, options: NativeMarkdownOptions): number {
  let bestIndex = -1;
  let bestLength = -1;
  for (let index = streamCaches.length - 1; index >= 0; index -= 1) {
    const entry = streamCaches[index]!;
    if (!sameConfig(entry, options)) continue;
    if (entry.source === markdown) return index;
    const len = entry.source.length;
    if (
      len > bestLength &&
      markdown.length > len &&
      (len === 0 ||
        (markdown.charCodeAt(0) === entry.source.charCodeAt(0) &&
          markdown.charCodeAt(len - 1) === entry.source.charCodeAt(len - 1) &&
          markdown.slice(0, len) === entry.source))
    ) {
      bestIndex = index;
      bestLength = len;
    }
  }
  return bestIndex;
}

export function prepareWholeNativeMarkdown(
  markdown: string,
  options: NativeMarkdownOptions,
): PreparedNativeMarkdown {
  if (!options.fileEmbedLabel) {
    return {
      markdown: markdownWithTextDirection(
        markdownForNativeRendering(markdown, options.fileLink),
        options.math,
      ),
      fileHrefs: EMPTY_FILE_HREFS,
    };
  }
  const content = markdownWithInlineFileLinks(markdownForNativeParsing(markdown), options.fileLink);
  const files = markdownWithFileEmbeds(content, options.fileEmbedLabel);
  return {
    markdown: markdownWithTextDirection(markdownWithTableBreaks(files.markdown), options.math),
    fileHrefs: files.fileHrefs,
  };
}

function sameHrefs(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const href of a) if (!b.has(href)) return false;
  return true;
}

/**
 * Produces the same output as transforming the whole Markdown string, but while text is appended
 * completed blocks keep their transformed Markdown so each update only transforms the growing tail.
 */
export function prepareNativeMarkdown(
  markdown: string,
  options: NativeMarkdownOptions,
): PreparedNativeMarkdown {
  const matchIndex = findMatchingCache(markdown, options);
  const matched = matchIndex === -1 ? null : streamCaches[matchIndex]!;
  if (matched !== null && matched.source === markdown) {
    return matched.result;
  }

  // Finished blocks keep their HTML check, so each update only scans the open block for tags.
  const split = splitMarkdownStreamBlocks(markdown);
  let chunks: ReadonlyArray<CachedChunk> =
    split?.finished.map((source, index) => {
      const cached = matched?.chunks[index];
      return cached !== undefined && cached.source === source
        ? cached
        : { source, hasHtml: markdownHtmlTags(source).length > 0, prepared: null };
    }) ?? [];
  let markdownOut: string;
  let hrefs: ReadonlySet<string>;
  // HTML normalization can expose reference definitions across block boundaries. Tags inside code
  // are left alone, so generics and placeholders in code keep the block path.
  if (
    split === null ||
    markdownHtmlTags(split.tail).length > 0 ||
    chunks.some((chunk) => chunk.hasHtml)
  ) {
    const whole = prepareWholeNativeMarkdown(markdown, options);
    markdownOut = whole.markdown;
    hrefs = whole.fileHrefs;
  } else {
    chunks = chunks.map((chunk) =>
      chunk.prepared === null
        ? { ...chunk, prepared: prepareWholeNativeMarkdown(chunk.source, options) }
        : chunk,
    );
    const tail = prepareWholeNativeMarkdown(split.tail, options);
    const parts: string[] = [];
    const merged = new Set<string>();
    for (const { prepared } of chunks) {
      parts.push(prepared!.markdown);
      for (const href of prepared!.fileHrefs) merged.add(href);
    }
    parts.push(tail.markdown);
    for (const href of tail.fileHrefs) merged.add(href);
    markdownOut = parts.join("");
    hrefs = merged.size === 0 ? EMPTY_FILE_HREFS : merged;
  }

  // Keep the set's identity while its contents hold, so link variants stay memoized between
  // updates that add no file embeds.
  if (matched !== null && sameHrefs(matched.result.fileHrefs, hrefs)) {
    hrefs = matched.result.fileHrefs;
  }
  const result: PreparedNativeMarkdown = { markdown: markdownOut, fileHrefs: hrefs };
  saveStreamCache(matchIndex, {
    fileLink: options.fileLink,
    math: options.math,
    fileEmbedLabel: options.fileEmbedLabel,
    source: markdown,
    chunks,
    result,
  });
  return result;
}
