import { useAtomValue } from "@effect/atom-react";
import {
  markdownHtmlParserAtom,
  parseMarkdownHtmlRanges,
  type MarkdownHtmlParser,
} from "@t3tools/client-runtime/markdown-html";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";
import { remarkKeepWindowsPaths } from "@t3tools/shared/markdownWindowsPaths";
import type { Definition, Root, RootContent } from "mdast";
import { toMarkdown } from "mdast-util-to-markdown";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { useMemo } from "react";
import { unified } from "unified";

export interface MarkdownImage {
  readonly url: string;
  readonly alt: string;
}

export type MarkdownPart =
  | { readonly kind: "markdown"; readonly line: number; readonly text: string }
  | {
      readonly kind: "image";
      readonly line: number;
      readonly slot?: number;
      readonly image: MarkdownImage;
    };

type Range = { readonly start: number; readonly end: number };
type ImageRange = Range & {
  readonly image: MarkdownImage;
  readonly title?: string | null | undefined;
  readonly lift: boolean;
  readonly inTable: boolean;
  readonly startLine: number;
  readonly endLine: number;
};

type InlineImage = Range & {
  readonly partIndex: number;
  readonly image: MarkdownImage;
  readonly title?: string | null | undefined;
  readonly inTable: boolean;
};

export interface ImageDocument {
  readonly parts: readonly MarkdownPart[];
  readonly inlineImages: readonly InlineImage[];
}

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsPaths).freeze();
const HTML_IMAGE = /<img(?=[\t\r\n />])/iu;
const HTML_MARKUP = /<[a-z!?/]/iu;
const tableImageOptions = { unsafe: [{ character: "|" }] };

function mayHaveImages(markdown: string) {
  return markdown.includes("![") || HTML_IMAGE.test(markdown);
}

function cacheBySource<T>(compute: (source: string) => T) {
  const cache = new Map<string, T>();
  let size = 0;
  return (source: string) => {
    const cached = cache.get(source);
    if (cached !== undefined) return cached;
    const result = compute(source);
    if (source.length > 128 * 1024) return result;
    size += source.length;
    cache.set(source, result);
    while (size > 256 * 1024 || cache.size > 64) {
      const oldest = cache.keys().next().value!;
      cache.delete(oldest);
      size -= oldest.length;
    }
    return result;
  };
}

const parseImageChunk = cacheBySource((markdown: string) => {
  const tree = parser.parse(markdown);
  const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
  const definitions = new Map<string, Definition>();
  function collect(node: Root | RootContent) {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node);
    }
    if ("children" in node) node.children.forEach(collect);
  }
  if (markdown.includes("]:")) collect(tree);

  const html: Array<Range & { lift: boolean; inTable: boolean }> = [];
  const images: ImageRange[] = [];
  const references: Array<{ start: number; identifier: string }> = [];
  function visit(parent: Root | RootContent, lift: boolean, inLink = false, inTable = false) {
    if (!("children" in parent)) return;
    inTable ||= parent.type === "tableCell";
    for (const node of parent.children) {
      const position = node.position;
      const from = position?.start.offset;
      const to = position?.end.offset;
      if (from === undefined || to === undefined || !position) continue;
      const start = from + bom;
      const end = to + bom;
      if (node.type === "imageReference" || node.type === "linkReference") {
        references.push({ start, identifier: node.identifier });
      }
      if (node.type === "html") {
        if (!inLink) html.push({ start, end, lift, inTable });
        continue;
      }
      if (node.type === "image" || node.type === "imageReference") {
        const target = node.type === "image" ? node : definitions.get(node.identifier);
        if (!inLink && target?.url) {
          images.push({
            start,
            end,
            startLine: position.start.line - 1,
            endLine: position.end.line - 1,
            image: { url: target.url, alt: node.alt ?? "" },
            title: target.title,
            lift,
            inTable,
          });
        }
        continue;
      }
      visit(
        node,
        parent === tree && node.type === "paragraph",
        inLink || node.type === "link" || node.type === "linkReference",
        inTable,
      );
    }
  }
  visit(tree, true);
  return { html, images, references, definitions, bom };
});

const IMAGE_PARSE_CHUNK_CHARS = 2 * 1024;
const parseImages = cacheBySource((markdown: string): ReturnType<typeof parseImageChunk> => {
  // References resolve against definitions anywhere in the document.
  if (markdown.length <= IMAGE_PARSE_CHUNK_CHARS * 2 || markdown.includes("]:")) {
    return parseImageChunk(markdown);
  }
  const { chunks } = splitMarkdown(markdown, IMAGE_PARSE_CHUNK_CHARS, { math: false });
  if (chunks.length <= 1) return parseImageChunk(markdown);
  const images: ImageRange[] = [];
  const html: ReturnType<typeof parseImageChunk>["html"] = [];
  let offset = 0;
  let line = 0;
  // Completed, image-bearing chunks keep the same parse while the end of the reply streams.
  for (const chunk of chunks) {
    if (mayHaveImages(chunk.text) || HTML_MARKUP.test(chunk.text)) {
      const parsed = parseImageChunk(chunk.text);
      for (const image of parsed.images) {
        images.push({
          ...image,
          start: image.start + offset,
          end: image.end + offset,
          startLine: image.startLine + line,
          endLine: image.endLine + line,
        });
      }
      for (const range of parsed.html) {
        html.push({ ...range, start: range.start + offset, end: range.end + offset });
      }
    }
    offset += chunk.text.length + (chunk.separator?.length ?? 0);
    line += chunk.lines;
  }
  return { html, images, references: [], definitions: new Map(), bom: 0 };
});

function needsHtml(markdown: string, parsed: ReturnType<typeof parseImages>) {
  return (
    parsed.html.length > 0 &&
    (parsed.images.length > 0 ||
      parsed.html.some(({ start, end }) => HTML_IMAGE.test(markdown.slice(start, end))))
  );
}

export function markdownImageHtmlNeeded(markdown: string) {
  return mayHaveImages(markdown) && needsHtml(markdown, parseImages(markdown));
}

export function useMarkdownImageDocument(markdown: string): ImageDocument;
export function useMarkdownImageDocument(markdown: string | null): ImageDocument | null;
export function useMarkdownImageDocument(markdown: string | null): ImageDocument | null {
  const needed = useMemo(() => markdown !== null && markdownImageHtmlNeeded(markdown), [markdown]);
  const html = useAtomValue(markdownHtmlParserAtom(needed));
  return useMemo(
    () => (markdown === null ? null : markdownImageDocument(markdown, html ?? undefined)),
    [markdown, html],
  );
}

function withHtmlImages(
  markdown: string,
  parsed: ReturnType<typeof parseImages>,
  parser: MarkdownHtmlParser,
): ImageRange[] {
  const { defaultTreeAdapter: adapter } = parser;
  const html = parseMarkdownHtmlRanges(markdown, parsed.html, parser);
  const images: ImageRange[] = [];
  let rangeIndex = 0;
  function visit(nodes: typeof html, root: boolean) {
    for (const node of nodes) {
      if (!adapter.isElementNode(node) || node.tagName === "a" || node.tagName === "pre") continue;
      const tag = node.sourceCodeLocation?.startTag;
      if (node.tagName !== "img" || !tag) {
        visit(node.childNodes, false);
        continue;
      }
      const url = node.attrs.find((attr) => attr.name === "src")?.value.trim();
      if (!url) continue;
      while (parsed.html[rangeIndex] && parsed.html[rangeIndex]!.end <= tag.startOffset) {
        rangeIndex++;
      }
      const range = parsed.html[rangeIndex];
      const from = beforeImageLine(markdown, tag.startOffset);
      images.push({
        start: tag.startOffset,
        end: tag.endOffset,
        startLine: tag.startLine - 1,
        endLine: tag.endLine - 1,
        image: { url, alt: node.attrs.find((attr) => attr.name === "alt")?.value ?? "" },
        title: node.attrs.find((attr) => attr.name === "title")?.value,
        lift:
          range?.lift === true &&
          range.start <= tag.startOffset &&
          (root || from === 0 || markdown[from] === "\r" || markdown[from] === "\n"),
        inTable: range?.inTable === true,
      });
    }
  }
  visit(html, true);
  const containers = html
    .flatMap((node) =>
      adapter.isElementNode(node) && node.sourceCodeLocation && node.tagName !== "img"
        ? [node.sourceCodeLocation]
        : [],
    )
    .sort((a, b) => a.startOffset - b.startOffset);
  let containerIndex = 0;
  for (const image of parsed.images) {
    while (containers[containerIndex] && containers[containerIndex]!.endOffset <= image.start) {
      containerIndex++;
    }
    const container = containers[containerIndex];
    images.push(
      container && container.startOffset <= image.start ? { ...image, lift: false } : image,
    );
  }
  return images.sort((a, b) => a.start - b.start);
}

function afterSpaces(text: string, start: number) {
  while (text[start] === " " || text[start] === "\t") start++;
  return start;
}

function afterImageLine(text: string, start: number): number | null {
  let end = afterSpaces(text, start);
  if (text[end] === "\\") end = afterSpaces(text, end + 1);
  if (text[end] === "\r") return end + (text[end + 1] === "\n" ? 2 : 1);
  if (text[end] === "\n") return end + 1;
  return end === text.length ? end : null;
}

function beforeImageLine(text: string, end: number) {
  while (text[end - 1] === " " || text[end - 1] === "\t") end--;
  if (text[end - 1] === "\n") end--;
  if (text[end - 1] === "\r") end--;
  return end;
}

function splitImages(
  markdown: string,
  imageRanges: readonly ImageRange[],
  parsed: ReturnType<typeof parseImages>,
  lift = true,
) {
  const groups: Array<{ start: number; end: number; nextLine: number; images: ImageRange[] }> = [];
  const lifted = new Set<ImageRange>();
  for (let index = lift ? imageRanges.length - 1 : -1; index >= 0; index--) {
    const image = imageRanges[index]!;
    if (!image.lift) continue;
    const previous = groups.at(-1);
    if (previous && afterSpaces(markdown, image.end) === previous.start) {
      previous.start = image.start;
      previous.images.push(image);
    } else {
      const end = afterImageLine(markdown, image.end);
      if (end === null) continue;
      groups.push({ start: image.start, end, nextLine: image.endLine + 1, images: [image] });
    }
    lifted.add(image);
  }

  const parts: MarkdownPart[] = [];
  const inlineImages: InlineImage[] = [];
  let nextImage = 0;
  let nextReference = 0;
  let addedDefinitions = 0;
  function addMarkdown(start: number, end: number, line: number) {
    const text = markdown.slice(start, end);
    if (groups.length > 0 && !text.trim()) return true;

    const missing = new Map<string, Definition>();
    while (nextReference < parsed.references.length) {
      const reference = parsed.references[nextReference]!;
      if (reference.start >= end) break;
      nextReference++;
      if (groups.length === 0 || reference.start < start) continue;
      const definition = parsed.definitions.get(reference.identifier);
      const from = (definition?.position?.start.offset ?? 0) + parsed.bom;
      const to = (definition?.position?.end.offset ?? 0) + parsed.bom;
      if (definition && (from < start || to > end)) missing.set(reference.identifier, definition);
    }
    const prefix = missing.size
      ? toMarkdown({ type: "root", children: [...missing.values()] }) + "\n"
      : "";
    addedDefinitions += prefix.length;
    if (addedDefinitions > 256 * 1024) return false;
    const droppedBom = prefix && start === 0 ? parsed.bom : 0;
    const partIndex = parts.length;
    parts.push({ kind: "markdown", line, text: prefix + text.slice(droppedBom) });
    while (nextImage < imageRanges.length) {
      const image = imageRanges[nextImage]!;
      if (image.start >= end) break;
      nextImage++;
      if (image.start < start || lifted.has(image)) continue;
      const delta = prefix.length - start - droppedBom;
      inlineImages.push({
        partIndex,
        start: image.start + delta,
        end: image.end + delta,
        image: image.image,
        title: image.title,
        inTable: image.inTable,
      });
    }
    return true;
  }

  let cursor = 0;
  let line = 0;
  for (const group of groups.toReversed()) {
    if (!addMarkdown(cursor, beforeImageLine(markdown, group.start), line)) {
      return splitImages(markdown, imageRanges, parsed, false);
    }
    for (const [slot, image] of group.images.toReversed().entries()) {
      parts.push({
        kind: "image",
        line: image.startLine,
        ...(slot > 0 ? { slot } : {}),
        image: image.image,
      });
    }
    cursor = group.end;
    line = group.nextLine;
  }
  if (!addMarkdown(cursor, markdown.length, line))
    return splitImages(markdown, imageRanges, parsed, false);
  return { parts, inlineImages };
}

function imageDocument(markdown: string, parser?: MarkdownHtmlParser): ImageDocument {
  const parsed = parseImages(markdown);
  const htmlNeeded = needsHtml(markdown, parsed);
  const images = !htmlNeeded
    ? parsed.images
    : parser
      ? withHtmlImages(markdown, parsed, parser)
      : parsed.images.map((image) => ({ ...image, lift: false }));
  return splitImages(markdown, images, parsed);
}

const markdownOnlyImages = cacheBySource((source) => imageDocument(source));
const imagesWithHtml = new WeakMap<
  MarkdownHtmlParser,
  ReturnType<typeof cacheBySource<ImageDocument>>
>();

export function markdownImageDocument(markdown: string, html?: MarkdownHtmlParser): ImageDocument {
  if (!mayHaveImages(markdown)) {
    return { parts: [{ kind: "markdown", line: 0, text: markdown }], inlineImages: [] };
  }
  if (!html) return markdownOnlyImages(markdown);
  let compute = imagesWithHtml.get(html);
  if (!compute) {
    compute = cacheBySource((source) => imageDocument(source, html));
    imagesWithHtml.set(html, compute);
  }
  return compute(markdown);
}

export function rewriteInlineMarkdownImages(
  document: ImageDocument,
  replacements: ReadonlyMap<string, string>,
): readonly MarkdownPart[] {
  if (replacements.size === 0) return document.parts;
  let nextImage = 0;
  return document.parts.map((part, partIndex) => {
    if (part.kind !== "markdown") return part;
    let text = "";
    let cursor = 0;
    while (document.inlineImages[nextImage]?.partIndex === partIndex) {
      const { image, title, start, end, inTable } = document.inlineImages[nextImage++]!;
      const url = replacements.get(image.url);
      if (url === undefined) continue;
      text += part.text.slice(cursor, start);
      text += toMarkdown(
        { type: "image", url, alt: image.alt, title: title ?? null },
        inTable ? tableImageOptions : undefined,
      ).trimEnd();
      cursor = end;
    }
    return cursor ? { ...part, text: text + part.text.slice(cursor) } : part;
  });
}
