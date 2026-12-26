import { mediaReferenceFileName } from "@t3tools/client-runtime/media-reference";
import type { PullRequestBodySegment } from "@t3tools/client-runtime/pull-request-markdown";
import { videoMimeType } from "@t3tools/shared/video";
import { mSource, msg } from "gt-react-native";
import type { MarkdownNode } from "../../lib/markdownDocument";
import type { MessageResolver } from "../../i18n/messages";

function isWebUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function pullRequestDescriptionContent(
  document: MarkdownNode,
  media: readonly PullRequestBodySegment[] = [],
  resolve: MessageResolver = mSource,
  resolveUrl: (url: string) => string = (url) => url,
) {
  const attachments = new Map<
    string,
    { readonly uri: string; readonly caption: string; readonly kind: "image" | "video" | "unknown" }
  >();
  const text: string[] = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "image") {
      const uri = node.url && resolveUrl(node.url);
      if (uri && isWebUrl(uri) && !attachments.has(uri)) {
        const isVideo = videoMimeType({ name: new URL(uri).pathname, mimeType: "" }) !== null;
        attachments.set(uri, {
          uri,
          caption: node.alt || node.title || resolve(isVideo ? msg("Video") : msg("Image")),
          kind: isVideo ? "video" : "image",
        });
      }
      return;
    }
    if (node.type === "html") return;
    if ("value" in node) text.push(node.value);
    if ("children" in node) node.children.forEach(visit);
    if (["paragraph", "heading", "listItem", "code"].includes(node.type)) text.push("\n");
    if (node.type === "break") text.push(" ");
  };
  visit(document);
  const collect = (segment: PullRequestBodySegment) => {
    if (segment.kind === "details") {
      segment.segments.forEach(collect);
      return;
    }
    if (segment.kind === "table") {
      segment.rows.flat().forEach((cell) => cell.segments.forEach(collect));
      return;
    }
    if (segment.kind === "attachment" && !attachments.has(segment.url)) {
      const name = mediaReferenceFileName({ kind: "url", url: segment.url });
      attachments.set(segment.url, {
        uri: segment.url,
        caption:
          segment.label ||
          (segment.media === "video" ? resolve(msg("Video")) : name || resolve(msg("Image"))),
        kind: segment.media,
      });
    }
  };
  media.forEach(collect);
  return { preview: text.join("").trim(), attachments: [...attachments.values()] };
}
