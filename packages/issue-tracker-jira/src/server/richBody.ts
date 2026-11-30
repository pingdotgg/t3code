import type { IssueRichBlock } from "@t3tools/contracts";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { attr, blocks, children, isNode, type AdfNode } from "./adf.ts";

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
export const htmlAttr = (node: Element, name: string) =>
  node.attrs.find((attribute) => attribute.name === name)?.value;

const ATTACHMENT_PATH =
  /^\/(?:rest\/api\/[23]\/attachment\/(?:content|thumbnail)\/(\d{1,32})|secure\/(?:attachment|thumbnail)\/(\d{1,32})\/[^/]+)\/?$/u;

function renderedImages(html: string | null | undefined, origin: string) {
  const images: Array<{
    readonly attachmentId: string;
    readonly alt: string;
    readonly mediaId?: string | undefined;
  }> = [];
  function visit(node: ChildNode, mediaId?: string) {
    if (!("tagName" in node)) return;
    const id = htmlAttr(node, "data-media-services-id") ?? mediaId;
    if (node.tagName === "img") {
      const url = URL.parse(htmlAttr(node, "src") ?? "", origin);
      const parts = url?.origin === origin ? ATTACHMENT_PATH.exec(url.pathname) : null;
      const attachmentId = parts?.[1] ?? parts?.[2];
      if (attachmentId) {
        images.push({
          attachmentId,
          alt: htmlAttr(node, "alt") ?? "",
          mediaId: id,
        });
      }
    }
    for (const child of node.childNodes) visit(child, id);
  }
  if (html) for (const child of parseFragment(html).childNodes) visit(child);
  return images;
}

const isMedia = (node: AdfNode) => node.type === "media" || node.type === "mediaInline";

function findMedia(node: AdfNode): AdfNode[] {
  return isMedia(node) ? [node] : children(node).flatMap(findMedia);
}

export function richBody(
  document: unknown,
  rendered: string | null | undefined,
  origin: string,
): ReadonlyArray<IssueRichBlock> | undefined {
  if (!isNode(document)) return undefined;
  const mediaNodes = findMedia(document);
  const images = mediaNodes.length === 0 ? [] : renderedImages(rendered, origin);
  const matched = new Map<AdfNode, Extract<IssueRichBlock, { kind: "image" }>>();
  for (const [index, node] of mediaNodes.entries()) {
    const id = attr(node, "id");
    const byId = id && images.find((image) => image.mediaId === id);
    // Some Jira responses omit media IDs. A one-to-one sequence avoids assigning an
    // image to a file in documents where Jira rendered only some of the media as images.
    const inOrder = images.length === mediaNodes.length ? images[index] : undefined;
    const image = byId || (inOrder?.mediaId === undefined ? inOrder : undefined);
    if (image) {
      matched.set(node, {
        kind: "image",
        attachmentId: image.attachmentId,
        alt: attr(node, "alt") ?? image.alt,
      });
    }
  }

  function render(nodes: ReadonlyArray<AdfNode>) {
    const result: IssueRichBlock[] = [];
    let markdown: AdfNode[] = [];
    function flush() {
      const text = blocks(markdown);
      if (text) result.push({ kind: "markdown", text });
      markdown = [];
    }
    for (const node of nodes) {
      const special = renderBlock(node);
      if (special === undefined) {
        markdown.push(node);
      } else {
        flush();
        result.push(...special);
      }
    }
    flush();
    return result;
  }

  function renderBlock(node: AdfNode): IssueRichBlock[] | undefined {
    switch (node.type) {
      case "expand":
      case "nestedExpand":
        return [
          { kind: "expand", title: attr(node, "title") ?? "", blocks: render(children(node)) },
        ];
      case "table":
        return [
          {
            kind: "table",
            rows: children(node)
              .filter((row) => row.type === "tableRow")
              .map((row) =>
                children(row)
                  .filter((cell) => cell.type === "tableCell" || cell.type === "tableHeader")
                  .map((cell) => ({
                    header: cell.type === "tableHeader",
                    colSpan: span(cell, "colspan"),
                    rowSpan: span(cell, "rowspan"),
                    blocks: render(children(cell)),
                  })),
              ),
          },
        ];
      case "media":
      case "mediaInline": {
        const image = matched.get(node);
        return image ? [image] : undefined;
      }
      case "bulletList":
      case "orderedList": {
        const items = children(node).map((item) => render(children(item)));
        if (!items.some((item) => item.some((part) => part.kind !== "markdown"))) {
          return undefined;
        }
        const order = Number(node.attrs?.["order"]);
        const start =
          node.type === "orderedList"
            ? Number.isSafeInteger(order) && order > 0
              ? order
              : 1
            : null;
        return [{ kind: "list", start, items }];
      }
      case "mediaSingle":
      case "mediaGroup":
      case "layoutSection":
      case "layoutColumn": {
        const result = render(children(node));
        return result.some((part) => part.kind !== "markdown") ? result : undefined;
      }
      case "panel":
      case "blockquote": {
        const result = render(children(node));
        return result.some((part) => part.kind !== "markdown")
          ? [{ kind: "quote", blocks: result }]
          : undefined;
      }
      case "paragraph": {
        const content = children(node);
        if (!content.some((child) => matched.has(child))) return undefined;
        const parts: AdfNode[] = [];
        let inlines: AdfNode[] = [];
        for (const child of content) {
          if (matched.has(child)) {
            if (inlines.length) parts.push({ type: "paragraph", content: inlines });
            parts.push(child);
            inlines = [];
          } else {
            inlines.push(child);
          }
        }
        if (inlines.length) parts.push({ type: "paragraph", content: inlines });
        return render(parts);
      }
      default:
        return undefined;
    }
  }

  const result = render(children(document));
  return result.some((part) => part.kind !== "markdown") ? result : undefined;
}

function span(node: AdfNode, key: string): number {
  const value = node.attrs?.[key];
  return typeof value === "number" && Number.isSafeInteger(value)
    ? Math.min(100, Math.max(1, value))
    : 1;
}

export function hasRenderedImage(
  rendered: string | null | undefined,
  origin: string,
  id: string,
): boolean {
  return renderedImages(rendered, origin).some(({ attachmentId }) => attachmentId === id);
}
