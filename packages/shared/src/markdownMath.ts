/// <reference types="mdast-util-to-hast" />
import type { Root } from "mdast";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { unified } from "unified";

import { escapeFileLinkDollars } from "./markdownLinks.ts";

const mathParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: true })
  .freeze();

export function parseMarkdownWithMath(
  source: string,
  parser: Pick<typeof mathParser, "parse"> = mathParser,
) {
  const original = parser.parse(source);
  const escaped = escapeFileLinkDollars(source, (links) =>
    markdownMathRanges(source, original, links),
  );
  if (!escaped) return original;
  const tree = parser.parse(escaped.source);
  // Remark offsets exclude the BOM, but the escape map includes it.
  const bom = source.startsWith("\uFEFF") ? 1 : 0;
  const toOriginal = (offset: number) => escaped.toOriginal(offset + bom) - bom;
  const restore = (node: Root | Root["children"][number]) => {
    if (node.position) {
      for (const point of [node.position.start, node.position.end]) {
        if (point.offset === undefined) continue;
        const start = point.offset - point.column + 1;
        point.offset = toOriginal(point.offset);
        point.column = point.offset - toOriginal(start) + 1;
      }
    }
    if ("children" in node) node.children.forEach(restore);
  };
  restore(tree);
  return tree;
}

/** Closed, parser-owned formulas with authored source for editors. */
export function markdownMathRanges(source: string, tree?: Root, linkStarts?: Set<number>) {
  const ranges: Array<{
    start: number;
    end: number;
    source: string;
    tex: string;
    display: boolean;
    inTable: boolean;
  }> = [];
  if (!mayContainMath(source)) return ranges;
  const sourceOffset = source.startsWith("\uFEFF") ? 1 : 0;
  const visit = (node: Root | Root["children"][number], inTable = false) => {
    const table = inTable || node.type === "tableCell";
    if (node.type === "link" && node.position?.start.offset !== undefined) {
      linkStarts?.add(node.position.start.offset + sourceOffset);
    }
    if (
      node.type === "math" ||
      node.type === "inlineMath" ||
      (node.type === "code" && node.lang === "math")
    ) {
      const position = node.position;
      const parserStart = position?.start.offset;
      const parserEnd = position?.end.offset;
      if (!position || parserStart === undefined || parserEnd === undefined) return;
      const start = parserStart + sourceOffset;
      const end = parserEnd + sourceOffset;
      const authored = source.slice(start, end);
      if (node.type === "code") {
        const open = /^[ \t]*(`{3,}|~{3,})/.exec(authored)?.[1];
        const close = /[\r\n][ \t>]*(`{3,}|~{3,})[ \t\r]*$/.exec(authored)?.[1];
        if (!open || !close || open[0] !== close[0] || close.length < open.length) return;
        // An unclosed fence keeps a would-be closer (e.g. indented 4+ spaces) in its value.
        const valueLines = node.value ? node.value.split(/\r\n|\r|\n/).length : 0;
        const spanLines = position.end.line - position.start.line + 1;
        if (spanLines < valueLines + 2) return;
      }
      const display = node.type !== "inlineMath" || /^(?:\$\$|\\\[)/.test(authored);
      ranges.push({ start, end, source: authored, tex: node.value, display, inTable: table });
    } else if ("children" in node) node.children.forEach((child) => visit(child, table));
  };
  visit(tree ?? parseMarkdownWithMath(source));
  return ranges;
}

/** Messages without these characters skip math parsing entirely. */
export function mayContainMath(text: string): boolean {
  return (
    mayContainDollarMath(text) ||
    text.includes("\\(") ||
    text.includes("\\[") ||
    /(?:`{3,}|~{3,})[ \t]*math\b/.test(text)
  );
}

/**
 * A `$` formula needs a closing `$` (or the second `$` of `$$`) after another `$` on its line and
 * not right after a space (micromark reads a tab as virtual spaces, which still close). So `$skill`
 * chips and prices skip the parser.
 */
function mayContainDollarMath(text: string): boolean {
  let previous = text.indexOf("$");
  while (previous !== -1) {
    const next = text.indexOf("$", previous + 1);
    if (next === -1) break;
    if (text[next - 1] !== " " && !/[\r\n]/.test(text.slice(previous + 1, next))) return true;
    previous = next;
  }
  return false;
}

export function mathKind(className: string | undefined): "inline" | "display" | null {
  if (!className?.includes("language-math")) return null;
  if (className.includes("math-display")) return "display";
  return className.includes("math-inline") ? "inline" : null;
}
