/// <reference types="mdast-util-to-hast" />
import type { Root } from "mdast";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { unified } from "unified";
import { literalFileLinkLabel } from "./markdownLinks.ts";
import { ascendingRangeLookup, type MarkdownRange } from "./markdownRanges.ts";

const mathParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: true })
  .freeze();

export function parseMarkdownWithMath(
  source: string,
  parser: Pick<typeof mathParser, "parse"> = mathParser,
) {
  const tree = parser.parse(source);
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

const DISPLAY_OPERATOR = /^[ \t>]*[=-][ \t]*$/m;

function isPlainParagraphOrDisplay(text: string) {
  if (!text.includes("$$") && !text.includes("\\[")) return !DISPLAY_OPERATOR.test(text);
  const close = text.startsWith("$$") ? "$$" : text.startsWith("\\[") ? "\\]" : null;
  if (!close || !text.endsWith(close)) return false;
  const tex = text.slice(2, -2);
  if (/\$|\\[[\]\\]|\\$/.test(tex)) return false;
  return tex
    .trim()
    .split("\n")
    .every((line) => /^[a-zA-Z\\]|^[=-]$/.test(line.trim()));
}

function joinDisplayOperators(text: string) {
  // Keep both spaces in \text{a = b} and the offsets of everything after it.
  return text.replace(
    /(\r\n?|\n)((?:[ \t]*>)*)([ \t]*[=-])([ \t]*(?:\r\n?|\n)\2[ \t]*)(?=\S)/g,
    (_, newline: string, quote: string, operator: string, gap: string, offset: number) => {
      const padding = " ".repeat(gap.length);
      const previous = text.slice(text.lastIndexOf("\n", offset - 1) + 1, offset);
      if (!previous.includes("%"))
        return " ".repeat(newline.length + quote.length) + operator + padding;
      // End a possible TeX comment, and avoid starting a Markdown list with "- x".
      return newline + quote + (operator.endsWith("=") ? operator + padding : padding + operator);
    },
  );
}

// Masking a real heading underline can turn the indented code after it into prose.
function originalCodeBlocks(markdown: string) {
  const ranges: MarkdownRange[] = [];
  if (/^[ \t>]*(?: {4}|\t)/m.test(markdown)) {
    const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
    const visit = (node: Root | Root["children"][number]) => {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (node.type === "code" && start !== undefined && end !== undefined) {
        ranges.push([start + bom, end + bom]);
      } else if ("children" in node) node.children.forEach(visit);
    };
    visit(parseMarkdownWithMath(markdown));
  }
  return ascendingRangeLookup(ranges);
}

export function protectDisplayMathOperators(markdown: string): string {
  const firstDollar = markdown.indexOf("$$");
  const dollars = firstDollar >= 0 && markdown.includes("$$", firstDollar + 2);
  if (!dollars && !(markdown.includes("\\[") && markdown.includes("\\]"))) return markdown;
  if (!DISPLAY_OPERATOR.test(markdown)) return markdown;
  // Starting remark on a mobile UI thread is expensive. Only skip it if every
  // operator is in an isolated display and no code, quote or HTML can contain it.
  const paragraphs = markdown.trimEnd().split(/\n{2,}/);
  if (!/[`~<>\r]/.test(markdown) && paragraphs.every(isPlainParagraphOrDisplay)) {
    return joinDisplayOperators(markdown);
  }

  // A standalone = or - can end a Setext heading before the parser sees the closing
  // delimiter. Mask just the operator to find closed formulas at their original offsets.
  const probe = markdown.replace(/^([ \t>]*)[=-](?=[ \t]*[\r\n])/gm, "$1x");
  const inCode = originalCodeBlocks(markdown);
  let result = "";
  let from = 0;
  for (const { start, end } of markdownMathRanges(probe)) {
    if (inCode(start)) continue;
    if (!markdown.startsWith("$$", start) && !markdown.startsWith("\\[", start)) continue;
    result += markdown.slice(from, start) + joinDisplayOperators(markdown.slice(start, end));
    from = end;
  }
  return result + markdown.slice(from);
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
