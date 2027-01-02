import { blankMarkdownCode } from "./markdownLinks.ts";

// Display math delimiters, the end of a line before a blank one, and the escapes that keep `\\[`
// and `\$$` literal.
const DISPLAY_MATH_TOKEN = /\\[\\$]|\$\$|\\[[\]]|\n(?=[ \t\r]*\n)/g;
// A lone TeX operator, which Markdown reads as a Setext underline: it ends the paragraph, and the
// formula has to stay inside one. Longer runs are left to Markdown.
const UNDERLINE_BREAK = /\n(?=[ \t]*[=-][ \t]*\r?$)/gm;
// A line that starts another block: a list item, a quote or a heading. What holds one is not one
// formula, like two list items that each end in a literal `$$`.
const BLOCK_START = /^[ \t]*(?:[-+*][ \t]+[^ \t\r\n]|\d{1,9}[.)][ \t]|>|#{1,6}[ \t])/m;
// Up to and with the line break, which TeX drops too.
const TEX_COMMENT = /(?<!\\)((?:\\\\)*)(%[^\n]*\n?)/g;
// The lookbehinds find a comment's `%`, not a literal `\%`, on the line before.
const OPERATOR_AFTER_COMMENT =
  /(\n(?=[ \t]*[=-][ \t]*\r?(?:\n|$))(?<=(?<!\\)(?:\\\\)*%[^\n]*\n)[ \t]*)([=-])([ \t]*(?:\r?\n[ \t]*)?)/g;
const OPERATOR_BREAK = /\r?\n(?=[ \t]*[=-][ \t]*\r?(?:\n|$))(?<!(?<!\\)(?:\\\\)*%[^\n]*\n)/g;
const QUOTE_OR_HEADING_START = /^[ \t]*(?:>|#{1,6}[ \t])/;
// An opener with nothing but list and footnote markers before it.
const BLOCK_OPENER = /^\s*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+|\[\^[^\]\s]+\]:[ \t]*)*\\\[\s*$/;
// A number other than 1 starts a list item only where no paragraph is open, else it is prose.
const MAYBE_PROSE_MARKER = /^\s*(?!1[.)])\d/;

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

const spaces = (text: string) => " ".repeat(text.length);

/** A formula's TeX at the same length, with no lone operator left on a line of its own. */
function joinedFormula(tex: string, inlineOnly: boolean): string {
  // md4c hands a formula over with its line breaks as spaces, so a comment would run to the end.
  // Other parsers keep them, and count bytes: there the operator joins the line after instead,
  // with `-` moved up to its term, as `- y` would start a list.
  const uncommented = inlineOnly
    ? tex.replace(TEX_COMMENT, (_, before: string, comment: string) => before + spaces(comment))
    : tex.replace(
        OPERATOR_AFTER_COMMENT,
        (_, before: string, operator: string, gap: string) =>
          before + (operator === "-" ? spaces(gap) + operator : operator + spaces(gap)),
      );
  return uncommented.replace(OPERATOR_BREAK, spaces);
}

/**
 * `markdown` with the line break before a lone `=` or `-` line of a display formula spaced out, at
 * the same offsets. md4c reads `$$…$$` and `\[…\]` only inside a paragraph (`inlineOnly`), remark
 * and Words only a `\[` after prose; the operator would end the paragraph as a Setext heading.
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
      const lineStart = markdown.lastIndexOf("\n", start - 2) + 1;
      const opener = markdown.slice(lineStart, lineEnd);
      // The opener already starts a block for a parser that has math blocks.
      const startsBlock = !inlineOnly && BLOCK_OPENER.test(opener);
      if (startsBlock && !MAYBE_PROSE_MARKER.test(opener)) continue;
      // Prose pairs literal `$$` (a price, a shell PID), so only `$$` lines make a formula.
      if (text === "$$") {
        const closerEnd = markdown.indexOf("\n", token.index);
        const closer = markdown.slice(
          markdown.lastIndexOf("\n", token.index) + 1,
          closerEnd === -1 ? undefined : closerEnd,
        );
        if (opener.trim() !== "$$" || closer.trim() !== "$$") continue;
      }
      // A heading is one line long.
      if (
        QUOTE_OR_HEADING_START.test(markdown.slice(lineStart, start - 2)) ||
        BLOCK_START.test(markdown.slice(lineEnd + 1, token.index))
      ) {
        continue;
      }
      // Text joined onto an opener that may start a block would turn the block into prose.
      const joinFrom = startsBlock ? lineEnd + 1 : start;
      whole +=
        markdown.slice(copied, joinFrom) +
        joinedFormula(markdown.slice(joinFrom, token.index), inlineOnly);
      copied = token.index;
    }
  }
  return copied === 0 ? markdown : whole + markdown.slice(copied);
}

/** Messages without these characters skip math parsing entirely. */
export function mayContainMath(text: string): boolean {
  return (
    mayContainDollarMath(text) ||
    text.includes("\\(") ||
    text.includes("\\[") ||
    /(?:(?<!`)`{3,}|(?<!~)~{3,})[ \t]*math\b/.test(text)
  );
}

/**
 * A `$` formula needs a closing `$` (or the second `$` of `$$`) after another `$` on its line and
 * not right after a space (micromark reads a tab as virtual spaces, which still close). So `$skill`
 * chips and prices skip the parser.
 */
function mayContainDollarMath(text: string): boolean {
  let previous = text.indexOf("$");
  while (previous !== -1) {
    const next = text.indexOf("$", previous + 1);
    if (next === -1) break;
    if (text[next - 1] !== " " && !/[\r\n]/.test(text.slice(previous + 1, next))) return true;
    previous = next;
  }
  return false;
}
