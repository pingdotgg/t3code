import { blankMarkdownCode } from "./markdownLinks.ts";

// Display math delimiters, the end of a line before a blank one, and the escapes that keep `\\[`
// and `\$$` literal.
const DISPLAY_MATH_TOKEN = /\\[\\$]|\$\$|\\[[\]]|\n(?=[ \t\r]*\n)/g;
const BLANK_LINE = /[ \t\r]*\n/y;
// A line Markdown reads as block syntax where TeX has an operator: a Setext underline or rule, a
// bullet, a quote. Each ends the paragraph, which the formula has to stay inside.
const BLOCK_LINE = /^[ \t]*(?:>|=+[ \t]*\r?$|-+[ \t]*\r?$|[-+*][ \t])/;
const BLOCK_LINE_BREAK = /\n(?=[ \t]*(?:>|=+[ \t]*\r?$|-+[ \t]*\r?$|[-+*][ \t]))/gm;
const TEX_COMMENT = /(?<!\\)%/;
const ATX_HEADING_START = /^[ \t>]*#{1,6}[ \t]/;

/** Whether such a line starts in `start..end`; asked in document order, so the scan is linear. */
function blockLineFinder(text: string) {
  let next = -2;
  return (start: number, end: number) => {
    if (next !== -1 && next < start) {
      BLOCK_LINE_BREAK.lastIndex = start;
      next = BLOCK_LINE_BREAK.exec(text)?.index ?? -1;
    }
    return next !== -1 && next < end;
  };
}

/** Where `line` continues after up to `depth` blockquote markers. */
function afterQuoteMarkers(line: string, depth: number): number {
  let content = 0;
  for (let marker = 0; marker < depth; marker++) {
    let index = content;
    while (line[index] === " " || line[index] === "\t") index++;
    if (line[index] !== ">") break;
    content = index + 1;
  }
  return content;
}

/** `markdown.slice(start, end)`, a formula's TeX, with each block line joined to the one before. */
function joinedFormula(markdown: string, start: number, end: number, quoteDepth: number): string {
  let joined = "";
  let from = start;
  for (
    let lineBreak = markdown.indexOf("\n", start);
    lineBreak !== -1 && lineBreak < end;
    lineBreak = markdown.indexOf("\n", lineBreak + 1)
  ) {
    const nextBreak = markdown.indexOf("\n", lineBreak + 1);
    const line = markdown.slice(
      lineBreak + 1,
      nextBreak === -1 || nextBreak > end ? end : nextBreak,
    );
    // In a quote the markers go too, or TeX would read them as greater-than signs.
    const content = afterQuoteMarkers(line, quoteDepth);
    if (!BLOCK_LINE.test(line.slice(content))) continue;
    const breakStart = Math.max(from, markdown[lineBreak - 1] === "\r" ? lineBreak - 1 : lineBreak);
    const contentStart = lineBreak + 1 + content;
    joined += markdown.slice(from, breakStart) + " ".repeat(contentStart - breakStart);
    from = contentStart;
  }
  return joined + markdown.slice(from, end);
}

/**
 * `markdown` with each display formula's line breaks before block syntax spaced out, at the same
 * offsets. md4c reads `$$…$$` and `\[…\]` only inside a paragraph (`inlineOnly`), remark and Words
 * only a `\[` with text after it; such a line would end the paragraph and split the formula.
 */
export function markdownWithWholeDisplayMath(markdown: string, inlineOnly: boolean): string {
  if (!markdown.includes("\\[") && !(inlineOnly && markdown.includes("$$"))) return markdown;
  const opens = (token: string) => token === "\\[" || (inlineOnly && token === "$$");
  // Between two delimiters of one paragraph, however they pair up: most formulas have no such
  // line, and only one that does pays for telling code from prose.
  const hasBlockLine = blockLineFinder(markdown);
  let previous = -1;
  let found = false;
  for (const token of markdown.matchAll(DISPLAY_MATH_TOKEN)) {
    const delimiter = opens(token[0]) || token[0] === "\\]";
    if (delimiter && previous !== -1 && hasBlockLine(previous, token.index)) {
      found = true;
      break;
    }
    if (delimiter) previous = token.index + 2;
    else if (token[0] === "\n") previous = -1;
  }
  if (!found) return markdown;

  // A delimiter in a code span or block is text, so formulas are paired without them.
  const prose = blankMarkdownCode(markdown);
  const splitsFormula = blockLineFinder(markdown);
  let open: { readonly closer: string; readonly start: number } | undefined;
  let whole = "";
  let copied = 0;
  for (const token of prose.matchAll(DISPLAY_MATH_TOKEN)) {
    const text = token[0];
    if (text === "\n") {
      // A blanked rule or code line is not a blank line.
      BLANK_LINE.lastIndex = token.index + 1;
      if (BLANK_LINE.test(markdown)) open = undefined;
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
      const before = markdown.slice(lineStart, start - 2);
      // Joining a comment's line would comment out the next, and a heading is one line long.
      if (TEX_COMMENT.test(markdown.slice(start, token.index)) || ATX_HEADING_START.test(before)) {
        continue;
      }
      const quoteDepth = before.includes(">") ? before.split(">").length - 1 : 0;
      whole +=
        markdown.slice(copied, start) + joinedFormula(markdown, start, token.index, quoteDepth);
      copied = token.index;
    }
  }
  return copied === 0 ? markdown : whole + markdown.slice(copied);
}
