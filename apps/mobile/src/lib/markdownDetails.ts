import {
  parseMarkdownHtmlRanges,
  type MarkdownHtmlParser,
} from "@t3tools/client-runtime/markdown-html";
import type { Root, RootContent } from "mdast";
import { msg } from "gt-react-native";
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

/** Reads folds from actual HTML while using Markdown positions to keep tags in code literal. */
export function splitMarkdownDetails(
  markdown: string,
  parser: MarkdownHtmlParser | null | undefined,
  resolve: MessageResolver = m,
): ReadonlyArray<MarkdownDetailsSegment> {
  const whole = [{ kind: "markdown", markdown, sourceOffset: 0 }] as const;
  if (parser === undefined || !mayHaveMarkdownDetails(markdown)) return whole;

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
  if (!ranges.some((range) => range.block)) return whole;
  if (parser === null) {
    // Keep the visible introduction while the HTML parser loads, so fold contents never flash.
    const firstFold = ranges.find(
      ({ start, end, block }) =>
        block && /^<details(?=[\t\r\n />])/iu.test(markdown.slice(start, end)),
    );
    return firstFold
      ? [{ kind: "markdown", markdown: markdown.slice(0, firstFold.start), sourceOffset: 0 }]
      : whole;
  }

  const { defaultTreeAdapter: adapter } = parser;
  const root = parseMarkdownHtmlRanges(markdown, ranges, parser);
  function plainText(node: (typeof root)[number]): string {
    if (adapter.isTextNode(node)) return node.value;
    return adapter.isElementNode(node) ? node.childNodes.map(plainText).join("") : "";
  }

  const segments: MarkdownDetailsSegment[] = [];
  let cursor = 0;
  let rangeIndex = 0;
  for (const node of root) {
    if (!adapter.isElementNode(node) || node.tagName !== "details") continue;
    const open = node.sourceCodeLocation?.startTag;
    if (!open) continue;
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
