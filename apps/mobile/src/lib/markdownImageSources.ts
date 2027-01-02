import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { parseMarkdownDocument, type MarkdownNode } from "./markdownDocument";

export function markdownImageSources(markdown: string): string[] {
  if (!markdown.includes("![") && !/<img[\s>]/i.test(markdown)) return [];
  const sources = new Set<string>();
  const visit = (node: MarkdownNode) => {
    if (node.type === "image") sources.add(node.url);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parseMarkdownDocument(markdown));
  return [...sources];
}

const hasImage = (node: MarkdownNode): boolean =>
  node.type === "image" ||
  node.type === "imageReference" ||
  ("children" in node && node.children.some(hasImage));

/** Whether `href` is media that a link with an image in it opens, such as a thumbnail's video. */
export function isMarkdownImageLink(markdown: string, href: string): boolean {
  if (mediaKindFromPath(href) === null) return false;
  const references = new Set<string>();
  const definitions = new Set<string>();
  let found = false;
  const visit = (node: MarkdownNode) => {
    if (node.type === "definition" && node.url === href) definitions.add(node.identifier);
    if ((node.type === "link" || node.type === "linkReference") && hasImage(node)) {
      if (node.type === "linkReference") references.add(node.identifier);
      else if (node.url === href) found = true;
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parseMarkdownDocument(markdown));
  return found || [...references].some((identifier) => definitions.has(identifier));
}
