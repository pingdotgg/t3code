import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { findAssistantCitationText } from "./assistantCitations.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";

type MarkdownNode = Root | RootContent;

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);

const INLINE_PARENTS = new Set([
  "paragraph",
  "heading",
  "link",
  "linkReference",
  "emphasis",
  "strong",
  "delete",
  "tableCell",
]);

/**
 * Rendered text, and how a mark can reach it: inside a text node whose characters map one to one
 * onto the source, or around a whole code span. A text node with escapes, entities or `$` can't take a
 * mark, but its literal `==` still needs escaping.
 */
interface Piece {
  readonly text: string;
  readonly source?:
    | { readonly kind: "text"; readonly start: number }
    | { readonly kind: "escaped" | "code"; readonly start: number; readonly end: number };
}

type MathRanges = ReturnType<typeof markdownMathRanges>;

function textSource(
  node: MarkdownNode,
  parent: MarkdownNode | null,
  markdown: string,
  math: MathRanges,
): Piece["source"] {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || node.type !== "text") return undefined;
  const raw = markdown.slice(start, end);
  // Math changes the characters; an autolink's text is its URL.
  if (math.some((range) => range.start <= start && end <= range.end)) return undefined;
  if (parent?.type === "link" && !markdown.startsWith("[", parent.position?.start.offset ?? 0))
    return undefined;
  // `[label]` and `[label][]` find their definition by the text a mark would change.
  if (parent?.type === "linkReference" && parent.referenceType !== "full") return undefined;
  return raw === node.value && !raw.includes("$")
    ? { kind: "text", start }
    : { kind: "escaped", start, end };
}

function collectPieces(
  node: MarkdownNode,
  parent: MarkdownNode | null,
  markdown: string,
  math: MathRanges,
  pieces: Piece[],
): void {
  if (
    node.type === "definition" ||
    node.type === "image" ||
    node.type === "imageReference" ||
    node.type === "html" ||
    (node.type === "code" && node.lang === "mermaid")
  )
    return;
  if (node.type === "break") {
    pieces.push({ text: "\n" });
    return;
  }
  if (node.type === "inlineCode") {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    pieces.push(
      start === undefined || end === undefined
        ? { text: node.value }
        : { text: node.value, source: { kind: "code", start, end } },
    );
    return;
  }
  if ("value" in node) {
    const source = textSource(node, parent, markdown, math);
    pieces.push(source ? { text: node.value, source } : { text: node.value });
    return;
  }
  if (!("children" in node)) return;
  const inline = INLINE_PARENTS.has(node.type);
  node.children.forEach((child, index) => {
    if (index > 0 && !inline) pieces.push({ text: "\n" });
    collectPieces(child, node, markdown, math, pieces);
  });
}

/**
 * Wraps the cited passage of an assistant reply in `==` highlight marks for the markdown renderer.
 * Text is marked only where it maps one to one onto the source and a code span only as a whole, so
 * link destinations, code and escapes stay intact; returns null when none of the passage can be marked.
 */
export function highlightAssistantCitation(
  markdown: string,
  citation: Pick<AssistantCitation, "text" | "start" | "end" | "prefix" | "suffix">,
): string | null {
  const pieces: Piece[] = [];
  const math = markdownMathRanges(markdown);
  collectPieces(parser.parse(markdown), null, markdown, math, pieces);

  // Whitespace collapses as in the citation's own offsets; `rawIndex` maps back to the pieces.
  let normalized = "";
  const rawIndex: number[] = [];
  let raw = 0;
  for (const piece of pieces) {
    for (const char of piece.text) {
      const space = /\s/.test(char);
      if (!(space && normalized.endsWith(" "))) {
        normalized += space ? " " : char;
        // One entry per UTF-16 unit, matching the citation's offsets.
        for (let unit = 0; unit < char.length; unit += 1) rawIndex.push(raw + unit);
      }
      raw += char.length;
    }
  }
  const match = findAssistantCitationText(normalized, citation);
  if (!match) return null;
  const rawStart = rawIndex[match.start] ?? 0;
  const rawEnd = (rawIndex[match.end - 1] ?? 0) + 1;

  const edits: Array<{ start: number; end: number; content: string }> = [];
  let pieceStart = 0;
  for (const piece of pieces) {
    const pieceEnd = pieceStart + piece.text.length;
    const from = Math.max(rawStart, pieceStart) - pieceStart;
    const to = Math.min(rawEnd, pieceEnd) - pieceStart;
    const marked = from < to ? markedRange(piece.text, from, to) : null;
    if (piece.source?.kind === "code" && marked) {
      const { start, end } = piece.source;
      edits.push({ start, end, content: `==${markdown.slice(start, end)}==` });
    } else if (piece.source?.kind === "escaped" && piece.text.includes("==")) {
      const { start, end } = piece.source;
      // Escape each bare `==`, stepping over formulas and the escapes already there.
      const content = markdown
        .slice(start, end)
        .replace(/(\\.)|={2,}/g, (run, escape, offset) =>
          escape ||
          math.some((range) => range.start <= start + offset && start + offset < range.end)
            ? run
            : "\\=".repeat(run.length),
        );
      edits.push({ start, end, content });
    } else if (piece.source?.kind === "text" && (marked || piece.text.includes("=="))) {
      // Literal `==` would also become a mark once highlighting is on, so it is escaped.
      edits.push({
        start: piece.source.start,
        end: piece.source.start + piece.text.length,
        content: rewriteText(piece.text, marked),
      });
    }
    pieceStart = pieceEnd;
  }
  if (!edits.some((edit) => edit.content.includes("=="))) return null;
  let result = markdown;
  for (let index = edits.length - 1; index >= 0; index -= 1) {
    const edit = edits[index]!;
    result = result.slice(0, edit.start) + edit.content + result.slice(edit.end);
  }
  return result;
}

/** The marked span without its outer whitespace, which a closing or opening mark cannot touch. */
function markedRange(text: string, from: number, to: number) {
  let start = from;
  let end = to;
  while (start < end && /\s/.test(text[start]!)) start += 1;
  while (end > start && /\s/.test(text[end - 1]!)) end -= 1;
  return start < end ? { start, end } : null;
}

function rewriteText(text: string, marked: { start: number; end: number } | null) {
  const escape = (value: string, equals = /={2,}/g) =>
    value.replace(equals, (run) => "\\=".repeat(run.length));
  if (!marked) return escape(text);
  // One mark per line: Nitro's Android renderer parses each line of a paragraph on its own.
  const lines = escape(text.slice(marked.start, marked.end), /=/g).replace(/[^\r\n]+/g, "==$&==");
  // Elsewhere a lone `=` stays, as in a directive's attributes, unless it touches the mark.
  return (
    escape(text.slice(0, marked.start), /={2,}|=$/g) +
    lines +
    escape(text.slice(marked.end), /={2,}|^=/g)
  );
}
