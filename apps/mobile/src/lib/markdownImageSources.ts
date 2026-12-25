import { createMarkdownBlockFold } from "@t3tools/shared/markdownStreamBlocks";

import { parseMarkdownDocument, type MarkdownNode } from "./markdownDocument";

const foldImageSources = createMarkdownBlockFold(parseImageSources, (blocks) => blocks.flat());

export function markdownImageSources(markdown: string): string[] {
  if (!mayHaveImage(markdown)) return [];
  const folded = foldImageSources(markdown);
  return [
    ...new Set(
      folded === null
        ? parseImageSources(markdown)
        : [...folded.finished, ...parseImageSources(folded.tail)],
    ),
  ];
}

function mayHaveImage(markdown: string): boolean {
  return markdown.includes("![") || /<img[\s>]/i.test(markdown);
}

function parseImageSources(markdown: string): string[] {
  if (!mayHaveImage(markdown)) return [];
  const sources: string[] = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "image") sources.push(node.url);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parseMarkdownDocument(markdown));
  return sources;
}
