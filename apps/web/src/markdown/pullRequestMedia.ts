import {
  standalonePullRequestLink,
  type PullRequestAttachment,
} from "@t3tools/client-runtime/pull-request-markdown";
import type { Element, ElementContent, Root } from "hast";

declare module "hast" {
  interface ElementData {
    pullRequestAttachment?: PullRequestAttachment;
  }
}

export function pullRequestAttachmentFromNode(node: Element | undefined) {
  return node?.data?.pullRequestAttachment;
}

function labelText(node: ElementContent): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return "";
  if (node.tagName === "img") return String(node.properties.alt ?? "");
  return node.children.map(labelText).join("");
}

function attachmentNode(attachment: PullRequestAttachment): Element {
  return {
    type: "element",
    tagName: "div",
    properties: {},
    data: { pullRequestAttachment: attachment },
    children:
      attachment.media === "video"
        ? []
        : [
            {
              type: "element",
              tagName: "img",
              properties: {
                src: attachment.url,
                alt: attachment.label ?? "",
                dataStandalone: true,
              },
              children: [],
            },
          ],
  };
}

function trimParagraphEdge(children: ElementContent[], atEnd: boolean) {
  while (children.length > 0) {
    const index = atEnd ? children.length - 1 : 0;
    const node = children[index]!;
    if (node.type === "text") {
      const value = atEnd ? node.value.trimEnd() : node.value.trimStart();
      if (value) {
        children[index] = { ...node, value };
        return;
      }
    } else if (node.type !== "element" || node.tagName !== "br") {
      return;
    }
    children.splice(index, 1);
  }
}

// Media inside these is part of them; a wrapper such as <div> or <details> is searched instead.
const OWNING_ELEMENTS = new Set(["a", "code", "pre", "table", "template", "textarea", "video"]);

function liftMedia(blocks: ElementContent[], source: string): ElementContent[] {
  const children: ElementContent[] = [];
  for (const block of blocks) {
    if (block.type !== "element" || OWNING_ELEMENTS.has(block.tagName)) {
      children.push(block);
      continue;
    }
    if (block.tagName !== "p") {
      children.push({ ...block, children: liftMedia(block.children, source) });
      continue;
    }
    let start = 0;
    const appendParagraph = (end: number) => {
      const nodes = block.children.slice(start, end);
      if (start > 0) trimParagraphEdge(nodes, false);
      if (end < block.children.length) trimParagraphEdge(nodes, true);
      if (nodes.length > 0) children.push({ ...block, children: nodes });
    };
    for (const [index, child] of block.children.entries()) {
      if (child.type !== "element" || child.tagName !== "a") continue;
      const { href } = child.properties;
      const from = child.position?.start.offset;
      const to = child.position?.end.offset;
      if (typeof href !== "string" || from === undefined || to === undefined) continue;
      const label = source[from] === "[" ? labelText(child).trim() : "";
      const attachment = standalonePullRequestLink(source, from, to, href, label);
      if (attachment === null) continue;
      if (attachment.linkEnd > to) {
        const next = block.children[index + 1];
        const suffix = source.slice(to, attachment.linkEnd);
        if (next?.type !== "text" || !next.value.startsWith(suffix)) continue;
        block.children[index + 1] = { ...next, value: next.value.slice(suffix.length) };
      }
      appendParagraph(index);
      children.push(attachmentNode(attachment.segment));
      start = index + 1;
    }
    if (start === 0) children.push(block);
    else appendParagraph(block.children.length);
  }
  return children;
}

export function liftPullRequestMedia(root: Root, source: string) {
  root.children = liftMedia(root.children as ElementContent[], source);
}
