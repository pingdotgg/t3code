import type { ListItem, Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { taskListMarkerOffset } from "./markdownTaskEdits.ts";

const parser = unified().use(remarkParse).use(remarkGfm);

// Mobile links an anchor only when its decoded href is http(s) or mailto.
function isHtmlLinkStart(tag: string): boolean {
  if (!/^<a\s/i.test(tag)) return false;
  for (const [, name, ...values] of tag.matchAll(
    /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
  )) {
    if (name?.toLowerCase() !== "href") continue;
    const href = (values.find((value) => value !== undefined) ?? "").replace(
      /&#(?:(\d+)|x([0-9a-f]+));/gi,
      (entity, decimal: string | undefined, hex: string | undefined) => {
        const codePoint = decimal ? Number.parseInt(decimal, 10) : Number.parseInt(hex!, 16);
        return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
      },
    );
    return /^(?:https?|mailto):/i.test(href.trim());
  }
  return false;
}

/** Hard breaks as U+2028, as iOS draws them; soft breaks stay "\n". */
function plainText(node: Nodes, inHtmlAnchor = false): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "break" || (node.type === "html" && /^<br\b/i.test(node.value))) {
    return "\u2028";
  }
  if (node.type === "html") {
    // Mirrors mobile's markdownWithHtml: these tags end the paragraph unless inside a link label.
    return !inHtmlAnchor && /^<(?:\/?(?:p|div|details)\b|summary\b|\/summary\s*>)/i.test(node.value)
      ? "\0"
      : "";
  }
  if (!("children" in node)) return "";
  let anchorEnd = -1;
  return node.children
    .map((child, index, siblings) => {
      if (child.type === "html" && isHtmlLinkStart(child.value)) {
        anchorEnd = siblings.findIndex(
          (sibling, position) =>
            position > index && sibling.type === "html" && /^<\/a[\s/>]/i.test(sibling.value),
        );
      }
      return plainText(child, inHtmlAnchor || index < anchorEnd);
    })
    .join("");
}

const lettersAndDigits = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "");

/** iOS sends the first paragraph whole. Android cuts it at a hard break, or any break with hard breaks on. */
function renderedTexts(item: ListItem): string[] {
  const first = item.children[0];
  const text = first?.type === "paragraph" ? plainText(first).split("\0", 1)[0]! : "";
  return [text, text.replace(/\u2028[^]*$/, ""), text.replace(/[\u2028\n][^]*$/, "")].map(
    lettersAndDigits,
  );
}

/**
 * Marker offset of the task at the native renderer's document-wide task index, or null unless its
 * text and pre-tap state match the tap.
 */
export function markdownTaskMarkerOffset(
  markdown: string,
  index: number,
  renderedText: string,
  checked: boolean,
): number | null {
  // Native attachments replace their labels, so the remaining text could name another task.
  if (renderedText.includes("\uFFFC")) return null;
  const tasks: Array<{ readonly item: ListItem; readonly offset: number }> = [];
  const collect = (node: Nodes) => {
    if (node.type === "listItem") {
      const first = node.children[0];
      const emptyTask =
        first?.type === "paragraph" &&
        /^\[[ xX]\][ \t]*$/.test(
          markdown.slice(first.position?.start.offset, first.position?.end.offset),
        );
      // Native enrmrkd only recognizes task markers on the same line as their list bullet.
      const start = node.position?.start.offset;
      const offset = start === undefined ? null : taskListMarkerOffset(markdown, start);
      if (
        (typeof node.checked === "boolean" || emptyTask) &&
        start !== undefined &&
        offset !== null &&
        !/[\r\n]/.test(markdown.slice(start, offset))
      ) {
        tasks.push({ item: node, offset });
      }
    }
    if ("children" in node) node.children.forEach(collect);
  };
  collect(parser.parse(markdown));
  const task = tasks[index];
  return task?.item.checked === !checked &&
    renderedTexts(task.item).includes(lettersAndDigits(renderedText))
    ? task.offset
    : null;
}
