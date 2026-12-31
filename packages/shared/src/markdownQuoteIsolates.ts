import type { Nodes } from "mdast";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import {
  DIRECTION_MARK,
  hasRightToLeftLetter,
  LETTER,
  opposingQuotes,
  POP_DIRECTIONAL_ISOLATE,
  QUOTE_MARK,
  textDirection,
  textDirectionIsolate,
  type TextDirection,
} from "./textDirection.ts";

export interface QuoteIsolateEdit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

const ISOLATE = /[\u200e\u200f]?[\u2066\u2067]|\u2069/g;

/** Rendered text without the marks `quoteIsolateEdits` adds, as the message has it. */
export function withoutQuoteIsolates(text: string): string {
  return text.replace(ISOLATE, "");
}

interface MappedLine {
  /** Where the line starts in the paragraph's text, and in the source. */
  readonly start: number;
  readonly end: number;
  readonly source: number;
}

// An isolate next to one of these could stop it from opening or closing emphasis.
const FRAGILE_AFTER = /^(?:_|[*~]+[^\p{L}\p{N}*~])/u;
const FRAGILE_BEFORE = /(?:_|[^\p{L}\p{N}*~][*~]+)$/u;

/** A paragraph's text, with the source offset of every line that is written as it renders. */
function mappedText(paragraph: Nodes, source: string) {
  const lines: MappedLine[] = [];
  let text = "";
  const visit = (node: Nodes, mapped: boolean) => {
    if (node.type !== "text") {
      // A reference's text can be its label, which has to keep matching its definition.
      if ("children" in node) {
        for (const child of node.children) visit(child, mapped && node.type !== "linkReference");
      } else if ("value" in node) text += " ";
      return;
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (mapped && start !== undefined && end !== undefined) {
      const written = source.slice(start, end).split("\n");
      const rendered = node.value.split("\n");
      let from = text.length;
      let at = start;
      if (written.length === rendered.length) {
        for (const [index, line] of rendered.entries()) {
          // A continuation line's indent and quote markers are not part of the text.
          if (written[index]!.endsWith(line)) {
            const lineSource = at + written[index]!.length - line.length;
            lines.push({ start: from, end: from + line.length, source: lineSource });
          }
          from += line.length + 1;
          at += written[index]!.length + 1;
        }
      }
    }
    text += node.value;
  };
  visit(paragraph, true);
  return { text, lines };
}

/**
 * Edits that isolate the quotes of one paragraph that read against `direction`, for native text.
 * `null` when one of them cannot be isolated without changing how the Markdown parses.
 */
export function quoteIsolateEdits(
  paragraph: Nodes,
  source: string,
  direction: TextDirection,
): QuoteIsolateEdit[] | null {
  const { text, lines } = mappedText(paragraph, source);
  const edits: QuoteIsolateEdit[] = [];
  const firstLetter = LETTER.exec(text)?.index ?? -1;
  let line = 0;
  const sourceOf = (offset: number) => {
    while (line < lines.length && lines[line]!.end <= offset) line += 1;
    const found = lines[line];
    return found && found.start <= offset ? found.source + offset - found.start : undefined;
  };
  for (const quote of opposingQuotes(text, direction)) {
    const open = sourceOf(quote.start - 1);
    const end = sourceOf(quote.end);
    if (open === undefined || end === undefined) return null;
    const start = open + 1;
    if (
      FRAGILE_AFTER.test(source.slice(start, start + 8)) ||
      FRAGILE_BEFORE.test(source.slice(Math.max(start, end - 8), end))
    ) {
      return null;
    }
    // Native text looks for its first letter outside isolates, so keep the line's direction.
    const holdsFirstLetter = quote.start <= firstLetter && firstLetter < quote.end;
    const isolate = textDirectionIsolate(text.slice(quote.start, quote.end));
    edits.push(
      {
        start,
        end: start,
        content: holdsFirstLetter ? DIRECTION_MARK[direction] + isolate : isolate,
      },
      { start: end, end, content: POP_DIRECTIONAL_ISOLATE },
    );
  }
  return edits;
}

function firstLetter(node: Nodes): string | undefined {
  if (node.type === "text" || node.type === "inlineCode") return LETTER.exec(node.value)?.[0];
  if (!("children" in node)) return undefined;
  for (const child of node.children) {
    const letter = firstLetter(child);
    if (letter) return letter;
  }
  return undefined;
}

/** Isolates quotes for a renderer that gives each paragraph the direction of its first letter. */
export function markdownWithQuoteIsolates(markdown: string): string {
  if (!QUOTE_MARK.test(markdown) || !hasRightToLeftLetter(markdown)) return markdown;
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  let out = bom;
  let cursor = 0;
  const visit = (node: Nodes) => {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      const direction = textDirection(firstLetter(node) ?? "");
      if (!direction) return;
      for (const edit of quoteIsolateEdits(node, source, direction) ?? []) {
        out += source.slice(cursor, edit.start) + edit.content;
        cursor = edit.end;
      }
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(parseMarkdownWithMath(markdown));
  return out + source.slice(cursor);
}
