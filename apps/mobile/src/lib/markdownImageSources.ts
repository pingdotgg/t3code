import { parseMarkdownDocument, type MarkdownNode } from "./markdownDocument";

export function markdownImageSources(markdown: string, document?: MarkdownNode): string[] {
  if (!markdown.includes("![") && !/<img[\s>]/i.test(markdown)) return [];
  const sources = new Set<string>();
  const visit = (node: MarkdownNode) => {
    if (node.type === "image") sources.add(node.url);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(document ?? parseMarkdownDocument(markdown));
  return [...sources];
}
