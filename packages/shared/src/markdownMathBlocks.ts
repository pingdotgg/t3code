import { visitMarkdownLines } from "./markdownLinks.ts";

const QUOTE_PREFIX = /^[ \t]*(?:>[ \t]*)*/;
const OPENING_LINE = /^[ \t]*(?:>[ \t]*)*((?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*)(\$\$(?!\$)|\\\[)/;
// A setext underline or a bullet, either of which ends the paragraph the equation is in.
const SPLITTING_LINE = /^(?:(?:=+|-+)[ \t\r]*$|[-+*][ \t])/;
const MAY_SPLIT = /^[ \t>]*(?:[-+*][ \t]|(?:=+|-+)[ \t\r]*$)/m;
const TEX_COMMENT = /(?<!\\)(?:\\\\)*%/;

const quoteDepth = (prefix: string) => prefix.split(">").length - 1;

function closes(text: string, closer: string): boolean {
  for (const [token] of text.matchAll(/\\.|\$\$/g)) if (token === closer) return true;
  return false;
}

// Parsers that read display math as inline text split it at a setext underline or bullet first. TeX
// reads a line break as a space, so such a line joins the one before it, keeping every offset.
// `readsMathBlocks`: the parser has block math, and splits only equations with text after `\[`.
export function markdownWithWholeMathBlocks(markdown: string, readsMathBlocks = false): string {
  if (
    !((!readsMathBlocks && markdown.includes("$$")) || markdown.includes("\\[")) ||
    !MAY_SPLIT.test(markdown)
  ) {
    return markdown;
  }
  const joins: Array<{ readonly start: number; readonly end: number }> = [];
  let open: {
    readonly closer: string;
    readonly quotes: number;
    /** Where the content of the list item holding the equation starts. */
    readonly indent: number;
    readonly joins: typeof joins;
    /** Whether the parser reads it whole already, or never will. */
    keeps: boolean;
  } | null = null;
  let previous = "";
  let previousEnd = -1;
  visitMarkdownLines(markdown, (line, start, code) => {
    if (open !== null && start !== previousEnd + 1) {
      if (open.closer === "\\]") open = null;
      // The next `$$` still closes this one rather than opening another.
      else open.keeps = true;
    }
    if (open === null) {
      const opening = code ? null : OPENING_LINE.exec(line);
      if (opening) {
        const [{ length }, listMarkers, delimiter] = opening;
        const closer = delimiter === "$$" ? "$$" : "\\]";
        const rest = line.slice(length);
        if (!closes(rest, closer)) {
          open = {
            closer,
            quotes: quoteDepth(QUOTE_PREFIX.exec(line)![0]),
            indent: listMarkers ? length - 2 : 0,
            joins: [],
            keeps: readsMathBlocks && (closer === "$$" || rest.trim() === ""),
          };
        }
      }
    } else {
      const prefix = QUOTE_PREFIX.exec(line)![0];
      if (
        prefix.length >= open.indent &&
        quoteDepth(prefix) === open.quotes &&
        SPLITTING_LINE.test(line.slice(prefix.length)) &&
        // Joined to a comment, the line would become part of it.
        !TEX_COMMENT.test(previous)
      ) {
        open.joins.push({
          start: previousEnd - (previous.endsWith("\r") ? 1 : 0),
          end: start + prefix.length,
        });
      }
      if (closes(line, open.closer)) {
        if (!open.keeps) joins.push(...open.joins);
        open = null;
      }
    }
    previous = line;
    previousEnd = start + line.length;
  });
  let joined = "";
  let from = 0;
  for (const { start, end } of joins) {
    joined += markdown.slice(from, start) + " ".repeat(end - start);
    from = end;
  }
  return joined + markdown.slice(from);
}
