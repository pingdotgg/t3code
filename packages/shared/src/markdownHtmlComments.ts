import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

function codeRanges(node: Nodes, ranges: Array<readonly [number, number]>): void {
  if (node.type === "code" || node.type === "inlineCode") {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) ranges.push([start, end]);
  } else if ("children" in node) {
    for (const child of node.children) codeRanges(child, ranges);
  }
}

/**
 * Replaces each HTML comment in Markdown with a space, except one that opens inside code (a code
 * span, a fenced or an indented block): that one is text the reader sees.
 */
export function withoutHiddenHtmlComments(markdown: string): string {
  if (!markdown.includes("<!--")) return markdown;
  const ranges: Array<readonly [number, number]> = [];
  codeRanges(parser.parse(markdown), ranges);
  let text = "";
  let from = 0;
  let range = 0;
  let open = markdown.indexOf("<!--");
  while (open !== -1) {
    while (range < ranges.length && ranges[range]![1] <= open) range++;
    const code = ranges[range];
    if (code !== undefined && code[0] <= open) {
      open = markdown.indexOf("<!--", code[1]);
      continue;
    }
    // A comment that opens outside code ends at the next `-->`, even one inside code.
    const close = markdown.indexOf("-->", open + 4);
    if (close === -1) break;
    text += `${markdown.slice(from, open)} `;
    from = close + 3;
    open = markdown.indexOf("<!--", from);
  }
  return text + markdown.slice(from);
}
