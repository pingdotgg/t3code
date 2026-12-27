/// <reference types="mdast-util-to-hast" />
import type { Root } from "mdast";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { unified } from "unified";
import { markdownWithWholeDisplayMath } from "./markdownDisplayMath.ts";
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

// `($/mo) to ($)`: closed where md4c would close it, and not across the cells of a table row, so
// `($5) and ($10)`, `$f(x)$` and a header with a unit per column skip the parse. The look-back is
// bounded so a row of many pipes stays linear.
const NATIVE_UNIT_PAIR =
  /\([^()$]*\$[^()$]*\)[^$|]*(?:(?<!^[ \t>]*\|.{0,200})\|[^$|]*)*\([^()$]*\$(?![^\s\p{P}\p{S}])/mu;

/**
 * md4c, which the mobile apps render with, pairs the `$` of `($/mo) to ($/mo)` as math. Escapes
 * those this parser reads as text, so such units show as they do on web.
 */
export function markdownWithNativeDollarUnits(markdown: string): string {
  if (!NATIVE_UNIT_PAIR.test(markdown)) return markdown;
  // Remark positions start after the optional byte order mark.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const units = new Set<number>();
  const visit = (node: Root | Root["children"][number], dollars: number[]) => {
    if (node.type === "link" || node.type === "linkReference") return;
    if (node.type === "text") {
      const start = node.position?.start.offset;
      if (start === undefined) return;
      for (const { 0: match, index } of source
        .slice(start, node.position?.end.offset)
        .matchAll(/\\.|\$/gsu))
        if (match === "$") dollars.push(start + index);
    } else if ("children" in node) {
      const leaf =
        node.type === "paragraph" || node.type === "heading" || node.type === "tableCell";
      const own = leaf ? [] : dollars;
      for (const child of node.children) visit(child, own);
      if (!leaf) return;
      own.forEach((end, index) => {
        const start = own[index - 1];
        if (start === undefined) return;
        const between = source.slice(start, end);
        const close = between.indexOf(")");
        if (close !== -1 && between.lastIndexOf("(") > close) units.add(start).add(end);
      });
    }
  };
  visit(parseMarkdownWithMath(source), []);
  let escaped = bom;
  let cursor = 0;
  for (const offset of units) {
    escaped += `${source.slice(cursor, offset)}\\`;
    cursor = offset;
  }
  return escaped + source.slice(cursor);
}

/** Messages without these characters skip math parsing entirely. */
export function mayContainMath(text: string): boolean {
  return (
    mayContainDollarMath(text) ||
    text.includes("\\(") ||
    text.includes("\\[") ||
    /(?:(?<!`)`{3,}|(?<!~)~{3,})[ \t]*math\b/.test(text)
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
