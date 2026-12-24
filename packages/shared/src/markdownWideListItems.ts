import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);
// Five spaces after a list marker leave no extra indentation in the code text, so only 6+ spaces recover.
const WIDE_LIST_ITEM =
  /(?:^|[\r\n])[\t >]*(?:(?:[-+*]|\d{1,9}[.)])[ \t][\t >]*)*(?:[-+*]|\d{1,9}[.)]) {6}/;
// The parser takes seconds on a line of thousands of nested markers, then overflows the stack.
const NESTS_TOO_DEEP = /^[ \t]*(?:(?:>|(?:[-+*]|\d{1,9}[.)])[ \t])[ \t]*){20}/m;
// Text that would open a heading, quote, list, fence or rule once dedented.
const STARTS_BLOCK =
  /^(?:[\t>]|(?:#{1,6}|[-+*]|\d{1,9}[.)])(?:\s|$)|`{3}|~{3}|([-*_])(?:[ \t]*\1){2,}[ \t]*(?:[\r\n]|$))/;
// A new task shifts the native renderer's task indexes, which count the original's tasks, a new
// definition can win over the document's own, and the phones draw no HTML blocks.
const HAS_TASK_DEFINITION_OR_HTML =
  /^[ \t>*+\-\d.)]*(?:\[(?:[ x]\]|(?:\\.|[^[\]\\])+\]:)|<(?:[!?/]|[a-z][\w-]*[\s/>]))/im;
// A fence can stay open past the text and take in the item's other children.
const HAS_FENCE = /^[ \t>*+\-\d.)]*(?:`{3}|~{3})/m;
const LINE_END = /\r\n?|\n|$/g;

type Edit = readonly [start: number, end: number];

/**
 * CommonMark reads text five or more spaces past a list marker as indented code. Web and Find in
 * Thread reparse it (`remarkNormalizeListItemIndentation`); the native mobile renderers cannot, so
 * this dedents it before they parse. An item that would then read differently stays code.
 */
export function markdownWithWideListItems(markdown: string): string {
  // remark-parse omits one initial BOM from its source offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  if (!WIDE_LIST_ITEM.test(source) || NESTS_TOO_DEEP.test(source)) return markdown;
  const items: Array<{ readonly edits: ReadonlyArray<Edit>; readonly nextLine: number }> = [];
  /** Lines that start a list item, and whether it still does right after a paragraph. */
  const itemLines = new Map<number, boolean>();
  const lineEnd = (offset: number) => {
    LINE_END.lastIndex = offset;
    return LINE_END.exec(source)!;
  };
  const visit = (node: Root | RootContent) => {
    if (!("children" in node)) return;
    if (node.type === "list") {
      node.children.forEach((item, index) => {
        const line = item.position!.start.line;
        const interrupts = item.children.length > 0 && (!node.ordered || node.start === 1);
        if (!itemLines.has(line)) itemLines.set(line, index > 0 || interrupts);
      });
    }
    const code = node.type === "listItem" ? node.children[0] : undefined;
    const start = code?.position?.start;
    if (
      code?.type === "code" &&
      start?.offset !== undefined &&
      start.line === node.position?.start.line &&
      source[start.offset] === " "
    ) {
      const lines = code.value.split(/\r\n?|\n/);
      const indent = /^ */.exec(lines[0]!)![0].length;
      const text = code.value.slice(indent);
      const edits: Edit[] = [];
      let offset = start.offset;
      let recovers =
        indent > 0 &&
        !STARTS_BLOCK.test(text) &&
        !HAS_TASK_DEFINITION_OR_HTML.test(text) &&
        !(node.children.length > 1 && HAS_FENCE.test(text));
      for (const line of lines) {
        const { index: end, 0: ending } = lineEnd(offset);
        const at = end - line.length;
        const edit = [at - 4, at + Math.min(indent, /^ */.exec(line)![0].length)] as const;
        offset = end + ending.length;
        if (!line.trim()) continue;
        // Only runs of spaces are removed; anything else leaves the item as CommonMark reads it.
        recovers &&= /^ +$/.test(source.slice(...edit));
        edits.push(edit);
      }
      if (recovers) {
        const blank = !/[^\t >]/.test(source.slice(offset, lineEnd(offset).index));
        items.push({ edits, nextLine: blank ? 0 : start.line + lines.length });
      }
    }
    node.children.forEach(visit);
  };
  visit(parser.parse(source));
  let result = bom;
  let offset = 0;
  for (const { edits, nextLine } of items) {
    // Any other line right after the item's text would continue its paragraph.
    if (nextLine > 0 && !itemLines.get(nextLine)) continue;
    for (const [start, end] of edits) {
      result += source.slice(offset, start);
      offset = end;
    }
  }
  return result + source.slice(offset);
}
