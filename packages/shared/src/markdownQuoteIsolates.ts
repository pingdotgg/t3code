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
  type OpposingQuote,
  type TextDirection,
} from "./textDirection.ts";

export interface QuoteIsolateEdit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

const ISOLATE = /[\u200e\u200f]?[\u2066\u2067]|\u2069/g;
const OWN_ISOLATE = /[\u2066-\u2069]|&#(?:0*829[4-7]|x0*206[6-9]);/i;

/**
 * Whether a message brings isolates of its own. It must get none from `quoteIsolateEdits`: nothing
 * could tell the two apart in the rendered text, and Cite needs the message's exact characters.
 */
export function hasOwnIsolates(message: string): boolean {
  return OWN_ISOLATE.test(message);
}

/** Text rendered from `message` without the marks `quoteIsolateEdits` adds. */
export function withoutQuoteIsolates(text: string, message: string): string {
  return hasOwnIsolates(message) ? text : text.replace(ISOLATE, "");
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

const LINE_START_LETTER = /^[^\p{L}\n]*(\p{L})/gmu;
const NEXT_IN_BLOCK = /[\p{L}\p{N}]|\n[ \t>]*(?:\n|[-*+][ \t]|\d+[.)][ \t])/gu;
const LETTERS_AT_ENDS = /^\p{L}(?:.*\p{L})?$/su;

/** Whether a quote of one script reads in order without isolates, whatever its line's direction. */
function readsInPlace(text: string, { start, end, direction }: OpposingQuote): boolean {
  const inside = text.slice(start, end);
  if (!LETTERS_AT_ENDS.test(inside)) return false;
  for (const [letter] of inside.matchAll(/\p{L}/gu)) {
    if (textDirection(letter) !== direction) return false;
  }
  // Another quote or a number right after it would join its run and swap sides with it.
  NEXT_IN_BLOCK.lastIndex = end;
  const next = NEXT_IN_BLOCK.exec(text)?.[0];
  if (!next || next.startsWith("\n")) return true;
  const nextDirection = textDirection(next);
  return nextDirection !== undefined && nextDirection !== direction;
}

/** Tells without parsing, erring towards true, whether a paragraph can hold a quote to isolate. */
function mayNeedIsolates(markdown: string): boolean {
  const lineDirections = new Set<TextDirection | undefined>();
  for (const match of markdown.matchAll(LINE_START_LETTER)) {
    lineDirections.add(textDirection(match[1]!));
  }
  return (["ltr", "rtl"] as const).some(
    (direction) =>
      lineDirections.has(direction) &&
      opposingQuotes(markdown, direction).some((quote) => !readsInPlace(markdown, quote)),
  );
}

/**
 * Isolates quotes for a renderer that gives each paragraph the direction of its first letter. The
 * caller checks `hasOwnIsolates` on the whole message, which `markdown` may be one block of.
 */
export function markdownWithQuoteIsolates(markdown: string): string {
  if (!QUOTE_MARK.test(markdown) || !hasRightToLeftLetter(markdown)) return markdown;
  if (!mayNeedIsolates(markdown)) return markdown;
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
