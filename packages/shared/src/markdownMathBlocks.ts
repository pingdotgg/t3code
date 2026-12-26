import { visitMarkdownLines } from "./markdownLinks.ts";

const QUOTE_PREFIX = /^[ \t]*(?:>[ \t]*)*/;
const OPENING_LINE = /^[ \t]*(?:>[ \t]*)*((?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*)(\$\$(?!\$)|\\\[)/;
const UNDERLINE = /^(?:=+|-+)[ \t\r]*$/;
const HAS_UNDERLINE = /^[ \t>]*(?:=+|-+)[ \t]*$/m;
const FENCE = /^(?:`{3}|~{3})/;
// The other lines that end a paragraph, and with it any inline math still open.
const BLOCK_START = /^(?:[-+*][ \t]+[^ \t\r]|1[.)][ \t]+[^ \t\r]|#{1,6}(?:[ \t\r]|$)|[ \t\r]*$)/;
const TEX_COMMENT = /(?<!\\)(?:\\\\)*%/;

const quoteDepth = (prefix: string) => prefix.split(">").length - 1;

function closes(text: string, closer: string): boolean {
  for (const [token] of text.matchAll(/\\.|\$+/g)) if (token === closer) return true;
  return false;
}

interface Join {
  readonly start: number;
  readonly end: number;
}

interface Equation {
  readonly start: number;
  end: number;
  readonly closer: string;
  readonly quotes: number;
  /** Where the content of the list item holding the equation starts. */
  readonly indent: number;
  joins: Join[];
  /** Left as written: the parser reads it whole already, or never will. */
  keeps: boolean;
}

function splitEquations(markdown: string, readsMathBlocks: boolean): Equation[] {
  const equations: Equation[] = [];
  let open: Equation | null = null;
  let previous = "";
  let start = 0;
  for (const line of markdown.split("\n")) {
    const prefix = QUOTE_PREFIX.exec(line)![0];
    const content = line.slice(prefix.length);
    const quotes = quoteDepth(prefix);
    const isUnderline = UNDERLINE.test(content);
    if (open !== null) {
      // Joined to a comment, the line would become part of it.
      const joins = isUnderline && prefix.length >= open.indent && !TEX_COMMENT.test(previous);
      if (FENCE.test(content)) open = null;
      else if (quotes !== open.quotes || (isUnderline ? !joins : BLOCK_START.test(content))) {
        // The next `$$` still closes this one rather than opening another.
        if (open.closer === "$$") open.keeps = true;
        else open = null;
      } else if (joins) {
        open.joins.push({
          start: start - (previous.endsWith("\r") ? 2 : 1),
          end: start + prefix.length,
        });
      }
    }
    if (open !== null) {
      if (closes(line, open.closer)) {
        open.end = start + line.length;
        if (!open.keeps && open.joins.length > 0) equations.push(open);
        open = null;
      }
    } else {
      const opening = OPENING_LINE.exec(line);
      if (opening) {
        const [{ length }, listMarkers, delimiter] = opening;
        const closer = delimiter === "$$" ? "$$" : "\\]";
        const rest = line.slice(length);
        if (!closes(rest, closer)) {
          open = {
            start,
            end: start,
            closer,
            quotes,
            indent: listMarkers ? length - 2 : 0,
            joins: [],
            keeps: readsMathBlocks && (closer === "$$" || rest.trim() === ""),
          };
        }
      }
    }
    previous = line;
    start += line.length + 1;
  }
  return equations;
}

// Parsers that read display math as inline text split it at a setext underline first. TeX reads a
// line break as a space, so such a line joins the one before it, keeping every offset.
// `readsMathBlocks`: the parser has block math, and splits only equations with text after `\[`.
export function markdownWithWholeMathBlocks(markdown: string, readsMathBlocks = false): string {
  if (
    !((!readsMathBlocks && markdown.includes("$$")) || markdown.includes("\\[")) ||
    !HAS_UNDERLINE.test(markdown)
  ) {
    return markdown;
  }
  const equations = splitEquations(markdown, readsMathBlocks);
  if (equations.length === 0) return markdown;
  let next = 0;
  visitMarkdownLines(markdown.slice(0, equations.at(-1)!.end), (_line, start, code) => {
    if (!code) return;
    while (next < equations.length && equations[next]!.end < start) next += 1;
    const equation = equations[next];
    if (equation && start >= equation.start) equation.joins = [];
  });
  let joined = "";
  let from = 0;
  for (const { start, end } of equations.flatMap((equation) => equation.joins)) {
    joined += markdown.slice(from, start) + " ".repeat(end - start);
    from = end;
  }
  return joined + markdown.slice(from);
}
