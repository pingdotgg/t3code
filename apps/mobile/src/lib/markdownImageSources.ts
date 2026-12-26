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

const isImage = (node: MarkdownNode) => node.type === "image" || node.type === "imageReference";

/** Whether `href` is an image that a link showing only images opens, such as a thumbnail's full size. */
export function isMarkdownImageLink(markdown: string, href: string): boolean {
  if (mediaKindFromPath(href) !== "image") return false;
  const references = new Set<string>();
  const definitions = new Set<string>();
  let found = false;
  const visit = (node: MarkdownNode) => {
    if (node.type === "definition" && node.url === href) definitions.add(node.identifier);
    if (
      (node.type === "link" || node.type === "linkReference") &&
      node.children.some(isImage) &&
      node.children.every(
        (child) => isImage(child) || (child.type === "text" && !child.value.trim()),
      )
    ) {
      if (node.type === "linkReference") references.add(node.identifier);
      else if (node.url === href) found = true;
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parseMarkdownDocument(markdown));
  return found || [...references].some((identifier) => definitions.has(identifier));
}
