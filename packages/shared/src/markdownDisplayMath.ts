import { blankMarkdownCode } from "./markdownLinks.ts";

// Display math delimiters, the end of a line before a blank one, and the escapes that keep `\\[`
// and `\$$` literal.
const DISPLAY_MATH_TOKEN = /\\[\\$]|\$\$|\\[[\]]|\n(?=[ \t\r]*\n)/g;
// A lone TeX operator, which Markdown reads as a Setext underline: it ends the paragraph, and the
// formula has to stay inside one. Longer runs are left to Markdown.
const UNDERLINE = /^[ \t]*[=-][ \t]*\r?$/;
const UNDERLINE_BREAK = /\n(?=[ \t]*[=-][ \t]*\r?$)/gm;
// A line that starts another block: a list item, a quote or a heading. What holds one is not one
// formula, like two list items that each end in a literal `$$`.
const BLOCK_START = /^[ \t]*(?:[-+*][ \t]+[^ \t\r\n]|\d{1,9}[.)][ \t]|>|#{1,6}[ \t])/m;
const TEX_COMMENT = /(?<!\\)%/;
const QUOTE_OR_HEADING_START = /^[ \t]*(?:>|#{1,6}[ \t])/;

/** Whether an underline starts in `start..end`; asked in document order, so the scan is linear. */
function underlineFinder(text: string) {
  let next = -2;
  return (start: number, end: number) => {
    if (next !== -1 && next < start) {
      UNDERLINE_BREAK.lastIndex = start;
      next = UNDERLINE_BREAK.exec(text)?.index ?? -1;
    }
    return next !== -1 && next < end;
  };
}

/** `markdown.slice(start, end)`, a formula's TeX, with each underline joined to the line before. */
function joinedFormula(markdown: string, start: number, end: number): string {
  let joined = "";
  let from = start;
  for (
    let lineBreak = markdown.indexOf("\n", start);
    lineBreak !== -1 && lineBreak < end;
    lineBreak = markdown.indexOf("\n", lineBreak + 1)
  ) {
    const nextBreak = markdown.indexOf("\n", lineBreak + 1);
    const lineEnd = nextBreak === -1 || nextBreak > end ? end : nextBreak;
    if (!UNDERLINE.test(markdown.slice(lineBreak + 1, lineEnd))) continue;
    const breakStart = Math.max(from, markdown[lineBreak - 1] === "\r" ? lineBreak - 1 : lineBreak);
    joined += markdown.slice(from, breakStart) + " ".repeat(lineBreak + 1 - breakStart);
    from = lineBreak + 1;
  }
  return joined + markdown.slice(from, end);
}

/**
 * `markdown` with the line break before a lone `=` or `-` line of a display formula spaced out, at
 * the same offsets. md4c reads `$$…$$` and `\[…\]` only inside a paragraph (`inlineOnly`), remark
 * and Words only a `\[` with text after it; the line would end the paragraph as a Setext heading.
 */
export function markdownWithWholeDisplayMath(markdown: string, inlineOnly: boolean): string {
  if (!markdown.includes("\\[") && !(inlineOnly && markdown.includes("$$"))) return markdown;
  const opens = (token: string) => token === "\\[" || (inlineOnly && token === "$$");
  // Between two delimiters of one paragraph, however they pair up: most formulas have no such
  // line, and only one that does pays for telling code from prose.
  const hasUnderline = underlineFinder(markdown);
  let previous = -1;
  let found = false;
  for (const token of markdown.matchAll(DISPLAY_MATH_TOKEN)) {
    const delimiter = opens(token[0]) || token[0] === "\\]";
    if (delimiter && previous !== -1 && hasUnderline(previous, token.index)) {
      found = true;
      break;
    }
    if (delimiter) previous = token.index + 2;
    else if (token[0] === "\n") previous = -1;
  }
  if (!found) return markdown;

  // A delimiter in a code span or block is text, so formulas are paired without them.
  const prose = blankMarkdownCode(markdown);
  const splitsFormula = underlineFinder(markdown);
  let open: { readonly closer: string; readonly start: number } | undefined;
  let whole = "";
  let copied = 0;
  for (const token of prose.matchAll(DISPLAY_MATH_TOKEN)) {
    const text = token[0];
    if (text === "\n") {
      // A code block is blanked like a blank line, and ends a formula like one.
      open = undefined;
    } else if (open === undefined) {
      if (opens(text)) open = { closer: text === "$$" ? "$$" : "\\]", start: token.index };
    } else if (text === open.closer) {
      const start = open.start + 2;
      open = undefined;
      if (!splitsFormula(start, token.index)) continue;
      const lineEnd = markdown.indexOf("\n", start);
      // Alone on its line, the opener already starts a block for a parser that has math blocks.
      if (!inlineOnly && markdown.slice(start, lineEnd).trim() === "") continue;
      const lineStart = markdown.lastIndexOf("\n", start - 2) + 1;
      // Prose pairs literal `$$` (a price, a shell PID), so only `$$` lines make a formula.
      if (text === "$$") {
        const closerEnd = markdown.indexOf("\n", token.index);
        const opener = markdown.slice(lineStart, lineEnd);
        const closer = markdown.slice(
          markdown.lastIndexOf("\n", token.index) + 1,
          closerEnd === -1 ? undefined : closerEnd,
        );
        if (opener.trim() !== "$$" || closer.trim() !== "$$") continue;
      }
      // Joining a comment's line would comment out the next, and a heading is one line long.
      if (
        TEX_COMMENT.test(markdown.slice(start, token.index)) ||
        QUOTE_OR_HEADING_START.test(markdown.slice(lineStart, start - 2)) ||
        BLOCK_START.test(markdown.slice(lineEnd + 1, token.index))
      ) {
        continue;
      }
      whole += markdown.slice(copied, start) + joinedFormula(markdown, start, token.index);
      copied = token.index;
    }
  }
  return copied === 0 ? markdown : whole + markdown.slice(copied);
}
