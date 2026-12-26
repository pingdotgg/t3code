import { visitMarkdownLines } from "./markdownLinks.ts";

const QUOTE_PREFIX = /^[ \t]*(?:>[ \t]*)*/;
const OPENING_LINE = /^[ \t]*(?:>[ \t]*)*((?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*)(\$\$(?!\$)|\\\[)/;
// Longer runs are left alone: people underline headings with them, and TeX has no use for them.
const OPERATOR = /^[-=][ \t\r]*$/;
const HAS_OPERATOR = /^[ \t>]*[-=][ \t]*$/m;
const BULLET = /^[-+*][ \t]+[^ \t\r]/;
// The other lines that end a paragraph, and with it any inline math still open.
const BLOCK_START = /^(?:`{3}|~{3}|1[.)][ \t]+[^ \t\r]|#{1,6}(?:[ \t\r]|$)|(?:=+|-+)?[ \t\r]*$)/;
const FENCE = /^(?:`{3}|~{3})/;
const TEX_COMMENT = /(?<!\\)(?:\\\\)*%/;

const quoteDepth = (prefix: string) => prefix.split(">").length - 1;

/** Whether `text` closes the equation, or shows that the pair around it is another one. */
function delimiterIn(text: string, closer: string): "closer" | "other" | null {
  let dollars = 0;
  for (const [token] of text.matchAll(/\\.|\$+/g)) {
    if (closer === "$$") dollars += token === closer ? 1 : 0;
    else if (token === closer) return "closer";
    else if (token === "\\[") return "other";
  }
  return dollars === 0 ? null : dollars % 2 === 1 ? "closer" : "other";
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
  hasOperator: boolean;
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
    const isOperator = OPERATOR.test(content);
    if (open !== null) {
      const isSplit = isOperator || BULLET.test(content);
      // Joined to a comment, the line would become part of it.
      const joins = isSplit && prefix.length >= open.indent && !TEX_COMMENT.test(previous);
      if (FENCE.test(content)) open = null;
      else if (quotes !== open.quotes || (isSplit ? !joins : BLOCK_START.test(content))) {
        // The next `$$` still closes this one rather than opening another.
        if (open.closer === "$$") open.keeps = true;
        else open = null;
      } else if (joins) {
        // Bullets alone are a list, in which a lone `-` is an empty item.
        open.hasOperator ||= isOperator && (content[0] === "=" || open.joins.length === 0);
        open.joins.push({
          start: start - (previous.endsWith("\r") ? 2 : 1),
          end: start + prefix.length,
        });
      }
    }
    const delimiter = open === null ? null : delimiterIn(line, open.closer);
    if (open !== null && delimiter !== null) {
      open.end = start + line.length;
      if (delimiter === "closer" && open.hasOperator && !open.keeps) equations.push(open);
      open = null;
    }
    if (open === null && delimiter !== "closer") {
      const opening = OPENING_LINE.exec(line);
      if (opening) {
        const [{ length }, listMarkers, opener] = opening;
        const closer = opener === "$$" ? "$$" : "\\]";
        const rest = line.slice(length);
        if (delimiterIn(rest, closer) === null) {
          open = {
            start,
            end: start,
            closer,
            quotes,
            indent: listMarkers ? length - 2 : 0,
            joins: [],
            hasOperator: false,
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

// Parsers that read display math as inline text split it at a lone `=` or `-` first. TeX reads a
// line break as a space, so such a line, and any bullet beside it, joins the one before it,
// keeping every offset. `readsMathBlocks`: the parser splits only equations with text after `\[`.
export function markdownWithWholeMathBlocks(markdown: string, readsMathBlocks = false): string {
  if (
    !((!readsMathBlocks && markdown.includes("$$")) || markdown.includes("\\[")) ||
    !HAS_OPERATOR.test(markdown)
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
