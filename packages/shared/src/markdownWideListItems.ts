import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);
const WIDE_LIST_ITEM = /(?:^|\n)[\t >]*(?:[-+*]|\d{1,9}[.)]) {5}/;

/**
 * CommonMark reads text five or more spaces past a list marker as indented code. Web and Find in
 * Thread reparse it as the item's text (`remarkNormalizeListItemIndentation`); the native mobile
 * renderers have no such pass, so this removes the first line's excess indentation from each of
 * the code's lines before they parse it.
 */
export function markdownWithWideListItems(markdown: string): string {
  if (!WIDE_LIST_ITEM.test(markdown)) return markdown;
  // remark-parse omits one initial BOM from its source offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const removals: Array<readonly [start: number, end: number]> = [];
  const lineEnd = (offset: number) => {
    const newline = source.indexOf("\n", offset);
    const end = newline === -1 ? source.length : newline;
    return source[end - 1] === "\r" ? end - 1 : end;
  };
  const visit = (node: Root | RootContent) => {
    if (!("children" in node)) return;
    const code = node.type === "listItem" ? node.children[0] : undefined;
    const start = code?.position?.start;
    if (
      code?.type === "code" &&
      start?.offset !== undefined &&
      start.line === node.position?.start.line &&
      source[start.offset] === " "
    ) {
      const lines = code.value.split("\n");
      const indent = /^ */.exec(lines[0]!)![0].length;
      const itemRemovals: Array<readonly [number, number]> = [];
      let offset = start.offset;
      for (const line of lines) {
        const end = lineEnd(offset);
        const text = end - line.length;
        const removal = [text - 4, text + Math.min(indent, /^ */.exec(line)![0].length)] as const;
        // Only runs of spaces are removed; anything else leaves the item as CommonMark reads it.
        if (line.trim() && !/^ +$/.test(source.slice(...removal))) return;
        if (line.trim()) itemRemovals.push(removal);
        offset = source.indexOf("\n", end) + 1;
      }
      if (indent > 0) removals.push(...itemRemovals);
      return;
    }
    node.children.forEach(visit);
  };
  visit(parser.parse(source));
  if (removals.length === 0) return markdown;
  let result = bom;
  let offset = 0;
  for (const [start, end] of removals) {
    result += source.slice(offset, start);
    offset = end;
  }
  return result + source.slice(offset);
}
