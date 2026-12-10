import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).freeze();

/** Markdown for a view that shows plain text: bold and code lose their marks, and code stays as written. */
export function markdownPlainText(markdown: string): string {
  let text = "";
  let at = 0;
  const replace = (start: number, end: number, shown: string) => {
    text += markdown.slice(at, start) + shown;
    at = end;
  };
  const visit = (node: Nodes) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "inlineCode") {
      replace(start, end, node.value);
    } else if (node.type === "code" && /[`~]/.test(markdown[start] ?? "")) {
      // The value has lost the fence's indent, so its first line must not keep it.
      let line = start;
      while (markdown[line - 1] === " ") line -= 1;
      replace(line === 0 || markdown[line - 1] === "\n" ? line : start, end, node.value);
    } else if (node.type === "strong") {
      replace(start, start + 2, "");
      node.children.forEach(visit);
      replace(end - 2, end, "");
    } else if ("children" in node) {
      node.children.forEach(visit);
    }
  };
  visit(parser.parse(markdown));
  return text + markdown.slice(at);
}
