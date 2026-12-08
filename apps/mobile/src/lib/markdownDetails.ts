import {
  parseMarkdownHtmlRanges,
  type MarkdownHtmlParser,
} from "@t3tools/client-runtime/markdown-html";
import type { Root, RootContent } from "mdast";
import { msg } from "gt-react-native";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { m, type MessageResolver } from "../i18n/messages";
import { parseMarkdownSource, splitLeadingBom } from "./markdownDocument";

export type MarkdownDetailsSegment =
  | { readonly kind: "markdown"; readonly markdown: string; readonly sourceOffset: number }
  | {
      readonly kind: "details";
      readonly summary: string;
      readonly body: string;
      readonly open: boolean;
      readonly sourceOffset: number;
    };

export function mayHaveMarkdownDetails(markdown: string): boolean {
  return /<details(?=[\t\r\n />])/iu.test(markdown);
}

function htmlRanges(markdown: string) {
  const [bom] = splitLeadingBom(markdown);
  const tree = parseMarkdownSource(markdown);
  const ranges: { start: number; end: number; block: boolean }[] = [];
  function collect(parent: Root | RootContent) {
    if (!("children" in parent) || parent.type === "link" || parent.type === "linkReference")
      return;
    for (const child of parent.children) {
      if (child.type === "html") {
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        if (start !== undefined && end !== undefined) {
          ranges.push({ start: start + bom.length, end: end + bom.length, block: parent === tree });
        }
      } else {
        collect(child);
      }
    }
  }
  collect(tree);
  return ranges;
}

const markdownInsideHtml = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(function () {
    (this.data().micromarkExtensions ??= []).push({ disable: { null: ["htmlFlow"] } });
  })
  .freeze();

function maskMarkdownCode(markdown: string) {
  const [bom] = splitLeadingBom(markdown);
  const parts: string[] = [];
  let cursor = 0;
  function visit(node: Root | RootContent) {
    if (node.type === "code" || node.type === "inlineCode") {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from === undefined || to === undefined) return;
      const start = from + bom.length;
      const end = to + bom.length;
      parts.push(
        markdown.slice(cursor, start),
        markdown.slice(start, end).replace(/[^\r\n]/g, " "),
      );
      cursor = end;
    } else if ("children" in node) {
      node.children.forEach(visit);
    }
  }
  visit(markdownInsideHtml.parse(markdown));
  return cursor === 0 ? markdown : parts.join("") + markdown.slice(cursor);
}

/** Reads folds from actual HTML while using Markdown positions to keep tags in code literal. */
export function splitMarkdownDetails(
  markdown: string,
  parser: MarkdownHtmlParser | null | undefined,
  resolve: MessageResolver = m,
): ReadonlyArray<MarkdownDetailsSegment> {
  const whole = [{ kind: "markdown", markdown, sourceOffset: 0 }] as const;
  if (parser === undefined || !mayHaveMarkdownDetails(markdown)) return whole;

  let ranges = htmlRanges(markdown);
  if (!ranges.some((range) => range.block)) return whole;
  if (parser === null) {
    // Keep the visible introduction while the HTML parser loads, so fold contents never flash.
    const firstFold = ranges.find(({ start, end, block }) => {
      if (!block || markdown.startsWith("<!--", start)) return false;
      return mayHaveMarkdownDetails(markdown.slice(start, end));
    });
    return firstFold
      ? [{ kind: "markdown", markdown: markdown.slice(0, firstFold.start), sourceOffset: 0 }]
      : whole;
  }

  // CommonMark treats the entire opening HTML block as raw text, including any code inside it.
  let source = markdown;
  if (ranges.some(({ block, start, end }) => block && /`|~{3}/u.test(markdown.slice(start, end)))) {
    source = maskMarkdownCode(markdown);
    if (source !== markdown) ranges = htmlRanges(source);
  }

  const { defaultTreeAdapter: adapter } = parser;
  const root = parseMarkdownHtmlRanges(source, ranges, parser);
  function plainText(node: (typeof root)[number]): string {
    if (adapter.isTextNode(node)) return node.value;
    return adapter.isElementNode(node) ? node.childNodes.map(plainText).join("") : "";
  }

  function* folds(nodes: typeof root): Iterable<ReturnType<typeof adapter.createElement>> {
    for (const node of nodes) {
      if (!adapter.isElementNode(node) || node.tagName === "a" || node.tagName === "pre") continue;
      if (node.tagName === "details") yield node;
      else yield* folds(node.childNodes);
    }
  }

  const segments: MarkdownDetailsSegment[] = [];
  let cursor = 0;
  let rangeIndex = 0;
  for (const node of folds(root)) {
    const open = node.sourceCodeLocation?.startTag;
    if (!open || open.startOffset < cursor) continue;
    while (ranges[rangeIndex] && ranges[rangeIndex]!.end <= open.startOffset) rangeIndex++;
    const range = ranges[rangeIndex];
    if (!range?.block || range.start > open.startOffset) continue;

    if (cursor < open.startOffset) {
      segments.push({
        kind: "markdown",
        markdown: markdown.slice(cursor, open.startOffset),
        sourceOffset: cursor,
      });
    }
    let bodyStart = open.endOffset;
    let label = "";
    const summary = node.childNodes.find(adapter.isElementNode);
    const summaryStart = summary?.sourceCodeLocation?.startTag?.startOffset;
    const summaryEnd = summary?.sourceCodeLocation?.endTag?.endOffset;
    if (
      summary?.tagName === "summary" &&
      summaryStart !== undefined &&
      summaryEnd !== undefined &&
      !markdown.slice(bodyStart, summaryStart).trim()
    ) {
      const labelHtml = parser.parseFragment(markdown.slice(summaryStart, summaryEnd));
      label = labelHtml.childNodes.map(plainText).join("").trim();
      bodyStart = summaryEnd;
    }
    const close = node.sourceCodeLocation?.endTag;
    segments.push({
      kind: "details",
      summary:
        label || resolve(msg({ context: "fallback summary of a collapsed section" })`Details`),
      body: markdown.slice(bodyStart, close?.startOffset ?? markdown.length),
      open: node.attrs.some((attribute) => attribute.name === "open"),
      sourceOffset: open.startOffset,
    });
    cursor = close?.endOffset ?? markdown.length;
  }
  if (segments.length === 0) return whole;
  if (cursor < markdown.length) {
    segments.push({ kind: "markdown", markdown: markdown.slice(cursor), sourceOffset: cursor });
  }
  return segments;
}
