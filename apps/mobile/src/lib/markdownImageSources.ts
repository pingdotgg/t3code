import { parseMarkdownDocument, type MarkdownNode } from "./markdownDocument";

const MAX_IMAGE_SOURCE_CACHE_ENTRIES = 128;
const MAX_CACHED_IMAGE_MARKDOWN_LENGTH = 65_536;
const imageSourcesCache = new Map<string, ReadonlyArray<string>>();

export function markdownImageSources(markdown: string): string[] {
  if (!markdown.includes("![") && !/<img[\s>]/i.test(markdown)) return [];
  const cacheable = markdown.length <= MAX_CACHED_IMAGE_MARKDOWN_LENGTH;
  if (cacheable) {
    const cached = imageSourcesCache.get(markdown);
    if (cached !== undefined) {
      imageSourcesCache.delete(markdown);
      imageSourcesCache.set(markdown, cached);
      return [...cached];
    }
  }
  const sources = new Set<string>();
  const visit = (node: MarkdownNode) => {
    if (node.type === "image") sources.add(node.url);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parseMarkdownDocument(markdown));
  const result = [...sources];
  if (cacheable) {
    imageSourcesCache.set(markdown, result);
    while (imageSourcesCache.size > MAX_IMAGE_SOURCE_CACHE_ENTRIES) {
      const oldest = imageSourcesCache.keys().next().value;
      if (oldest === undefined) break;
      imageSourcesCache.delete(oldest);
    }
  }
  return result;
}
