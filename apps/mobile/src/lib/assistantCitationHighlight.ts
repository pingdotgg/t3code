import type { AssistantCitation } from "@t3tools/contracts";
import { findAssistantCitationText } from "@t3tools/shared/assistantCitations";

import { parseMarkdownSource, type MarkdownNode } from "./markdownDocument";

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

/** Rendered text, and where a text node's characters sit in the source when they map one to one. */
interface Piece {
  readonly text: string;
  readonly sourceStart?: number;
}

function rewritable(node: MarkdownNode, parent: MarkdownNode | null, markdown: string) {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || node.type !== "text") return undefined;
  const raw = markdown.slice(start, end);
  // Escapes, entities and math change the characters; an autolink's text is its URL.
  if (raw !== node.value || raw.includes("$")) return undefined;
  if (parent?.type === "link" && !markdown.startsWith("[", parent.position?.start.offset ?? 0))
    return undefined;
  return start;
}

function collectPieces(
  node: MarkdownNode,
  parent: MarkdownNode | null,
  markdown: string,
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
  if ("value" in node) {
    const sourceStart = rewritable(node, parent, markdown);
    pieces.push(
      sourceStart === undefined ? { text: node.value } : { text: node.value, sourceStart },
    );
    return;
  }
  if (!("children" in node)) return;
  const inline = INLINE_PARENTS.has(node.type);
  node.children.forEach((child, index) => {
    if (index > 0 && !inline) pieces.push({ text: "\n" });
    collectPieces(child, node, markdown, pieces);
  });
}

/**
 * Wraps the cited passage of an assistant reply in `==` highlight marks for the markdown renderer.
 * Only text that maps one to one onto the source is marked, so links, code and escapes stay intact;
 * returns null when none of the passage can be marked.
 */
export function highlightAssistantCitation(
  markdown: string,
  citation: Pick<AssistantCitation, "text" | "start" | "end" | "prefix" | "suffix">,
): string | null {
  const pieces: Piece[] = [];
  collectPieces(parseMarkdownSource(markdown), null, markdown, pieces);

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
    if (piece.sourceStart !== undefined) {
      const from = Math.max(rawStart, pieceStart) - pieceStart;
      const to = Math.min(rawEnd, pieceEnd) - pieceStart;
      const marked = from < to ? markedRange(piece.text, from, to) : null;
      // Literal `==` would also become a mark once highlighting is on, so it is escaped.
      if (marked || piece.text.includes("==")) {
        edits.push({
          start: piece.sourceStart,
          end: piece.sourceStart + piece.text.length,
          content: rewriteText(piece.text, marked),
        });
      }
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
  let result = "";
  for (let index = 0; index <= text.length; index += 1) {
    if (marked && (index === marked.start || index === marked.end)) result += "==";
    if (index === text.length) break;
    const char = text[index]!;
    result += char === "=" ? "\\=" : char;
  }
  return result;
}
