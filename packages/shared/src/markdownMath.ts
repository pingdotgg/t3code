/// <reference types="mdast-util-to-hast" />
import type { Root } from "mdast";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { unified } from "unified";
import { markdownWithWholeDisplayMath, mayContainMath } from "./markdownDisplayMath.ts";
import { literalFileLinkLabel } from "./markdownLinks.ts";

const mathParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: true })
  .freeze();

export function parseMarkdownWithMath(
  source: string,
  parser: Pick<typeof mathParser, "parse"> = mathParser,
) {
  const tree = parser.parse(markdownWithWholeDisplayMath(source, false));
  const hasReference = source.includes("]:");
  if (!source.includes("$") || (!source.includes("](") && !hasReference)) return tree;
  // Remark positions start after the optional byte order mark.
  const markdown = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: Root | Root["children"][number]) => {
    if (node.type === "definition") {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    } else if ("children" in node) node.children.forEach(collectDefinitions);
  };
  if (hasReference) collectDefinitions(tree);
  const visit = (node: Root | Root["children"][number]) => {
    if (node.type === "link" || node.type === "linkReference") {
      const url = node.type === "link" ? node.url : definitions.get(node.identifier);
      const start = node.children[0]?.position?.start;
      const end = node.children.at(-1)?.position?.end;
      if (url !== undefined && start && end) {
        const value = literalFileLinkLabel(markdown, url, node.children);
        if (value !== null) node.children = [{ type: "text", value, position: { start, end } }];
      }
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(tree);
  return tree;
}

/** Closed, parser-owned formulas with authored source for editors. */
export function markdownMathRanges(source: string, tree?: Root) {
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

const TEX_DELIMITER_REFERENCES: Readonly<Record<string, string>> = {
  "\\(": "&#40;",
  "\\)": "&#41;",
  "\\[": "&#91;",
  "\\]": "&#93;",
};

/**
 * Edits that keep `\(…\)` and `\[…\]` as the escaped brackets a forge reads them as, for a renderer
 * that reads them as formulas. `$` formulas are left alone.
 */
export function literalTexDelimiterEdits(source: string) {
  if (!source.includes("\\(") && !source.includes("\\[")) return [];
  return markdownMathRanges(source).flatMap((range) =>
    /^\\[([]/.test(range.source)
      ? [...range.source.matchAll(/\\[^]/g)].flatMap((escape) => {
          const value = TEX_DELIMITER_REFERENCES[escape[0]];
          const start = range.start + escape.index;
          return value === undefined ? [] : [{ start, end: start + 2, value }];
        })
      : [],
  );
}

export function markdownWithLiteralTexDelimiters(source: string): string {
  let result = "";
  let cursor = 0;
  for (const { start, end, value } of literalTexDelimiterEdits(source)) {
    result += source.slice(cursor, start) + value;
    cursor = end;
  }
  return result + source.slice(cursor);
}

export function mathKind(className: string | undefined): "inline" | "display" | null {
  if (!className?.includes("language-math")) return null;
  if (className.includes("math-display")) return "display";
  return className.includes("math-inline") ? "inline" : null;
}
