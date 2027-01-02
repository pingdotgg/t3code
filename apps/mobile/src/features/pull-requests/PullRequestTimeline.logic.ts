import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { parseMarkdownDocument, type MarkdownNode } from "../../lib/markdownDocument";
import { pullRequestDescriptionContent } from "./pullRequestDescriptionContent";

export function collapsedTimelineCommentMarkdown(body: string) {
  return body.slice(0, splitsSurrogatePair(body, 1200) ? 1199 : 1200);
}

const hasImage = (node: MarkdownNode): boolean =>
  ["image", "imageReference"].includes(node.type) ||
  ("children" in node && node.children.some(hasImage));

export function hasCommentBody(body: string) {
  const document = parseMarkdownDocument(body);
  return pullRequestDescriptionContent(document).preview !== "" || hasImage(document);
}
