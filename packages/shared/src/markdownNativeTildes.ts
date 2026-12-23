import { visitMarkdownLines } from "./markdownLinks.ts";
import { nativeMathRanges } from "./markdownNativeAutolinks.ts";

// A `~` on its own that md4c may open or close a strikethrough with. One after a backslash is an
// escape, which already renders as text.
const OPENER = /(?<![~\\])~(?![~\s])/g;
const CLOSER = /(?<![~\\\s])~(?!~)/g;
const PARAGRAPH_END = /\n[ \t\r>]*\n/g;

const indexFrom = (pattern: RegExp, text: string, from: number): number => {
  pattern.lastIndex = from;
  return pattern.exec(text)?.index ?? -1;
};

/** Whether two single tildes of one paragraph may strike the text between them. */
function mayStrike(text: string): boolean {
  let opener = indexFrom(OPENER, text, 0);
  let closer = -1;
  while (opener >= 0) {
    // A closer found past this paragraph is still the next one for the paragraphs before it.
    if (closer <= opener) closer = indexFrom(CLOSER, text, opener + 1);
    if (closer < 0) return false;
    const end = indexFrom(PARAGRAPH_END, text, opener);
    if (end < 0 || closer < end) return true;
    opener = indexFrom(OPENER, text, end);
  }
  return false;
}

/** The end of each code span by its start, or null when a backtick is left without a partner. */
function codeSpanEnds(text: string): Map<number, number> | null {
  const ends = new Map<number, number>();
  let open: { start: number; length: number } | undefined;
  for (const { 0: run, index } of text.matchAll(/`+/g)) {
    if (open === undefined) open = { start: index, length: run.length };
    else if (open.length === run.length) {
      ends.set(open.start, index + run.length);
      open = undefined;
    }
  }
  return open === undefined ? ends : null;
}

// Lines that may be rows, items or headings of their own, which a code span cannot leave.
const OWN_LINES = /\||\n[ \t]*(?:[-+*>#=]|\d+[.)])/;
// Code to md4c that the line scan may call prose: a list item's first line, or after a table row.
const INDENTED_ITEM = /^[ \t>]*(?:[-+*]|\d+[.)])(?: {5}| *\t)/m;
const INDENTED_LINE = /\n[ >]*(?: {4}|\t)/;
// An HTML block runs to a blank line, over a fence the line scan would see open there.
const HTML_LINE = /^[ \t>]*<\/?[a-z][a-z\d-]*[\s/>]/i;
// The one tag the renderer reads, as a player for its `src`; it draws the others as text.
const VIDEO = /<video\b/i;
const FENCE = /`{3}|~{3}/;
// A table runs to a blank line too.
const TABLE_DELIMITER = /^[ >]*\|?[ \t]*:?-+:?[ \t]*\|[-:| \t\r]*$/;

// Code spans, `<url>`, link destinations and bare URLs, or a single tilde outside them.
const TOKEN =
  /`+|<[^<>\s]*>|\]\((?:[^()\\\n]|\\.|\([^()\n]*\))*\)|(?:https?:\/\/|www\.)[^\s<]*|(?<![~\\])~(?!~)/g;
// With link definitions, a label is also what the definition is looked up by.
const TOKEN_OR_LABEL = new RegExp(`\\[[^[\\]\\n]*\\](?!\\()|${TOKEN.source}`, "g");

function escapeProse(text: string, math: boolean, definitions: boolean): string {
  if (!mayStrike(text) || text.includes("\\`") || VIDEO.test(text)) return text;
  const row = text.indexOf("|");
  if (INDENTED_ITEM.test(text) || (row >= 0 && INDENTED_LINE.test(text.slice(row)))) return text;
  const spans = codeSpanEnds(text);
  if (spans === null) return text;
  if (spans.size > 0 && OWN_LINES.test(text) && !text.split("\n").every(codeSpanEnds)) return text;
  // An unclosed `\(` is found before the `$` formula around it.
  const formulas = math ? [...nativeMathRanges(text)].sort((a, b) => a[0] - b[0]) : [];
  // Whether the formula or the code span wins depends on md4c's order.
  if (formulas.some(([from, to]) => text.slice(from, to).includes("`"))) return text;
  const parts: string[] = [];
  let cursor = 0;
  let formula = 0;
  const tokens = definitions ? TOKEN_OR_LABEL : TOKEN;
  tokens.lastIndex = 0;
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const { index } = token;
    if (token[0][0] === "`") tokens.lastIndex = spans.get(index) ?? tokens.lastIndex;
    if (token[0] !== "~") continue;
    while (formula < formulas.length && formulas[formula]![1] <= index) formula += 1;
    if (formula < formulas.length && formulas[formula]![0] <= index) continue;
    parts.push(text.slice(cursor, index), "&#126;");
    cursor = index + 1;
  }
  return parts.join("") + text.slice(cursor);
}

/**
 * Writes prose's single tildes as `&#126;`, since md4c strikes the text between two (`10~20, 80~90`).
 * Code and, with `math`, formulas would show the entity, and another parser's tree can place them
 * differently than md4c. So this scans lines, and leaves text with unclear backticks as it is.
 */
export function markdownWithLiteralTildes(markdown: string, math: boolean): string {
  if (!mayStrike(markdown)) return markdown;
  const definitions = markdown.includes("]:");
  const parts: string[] = [];
  let cursor = 0;
  let start = 0;
  let end = -1;
  let previousEnd = -1;
  let overFence = false;
  let ambiguous = false;
  const flush = () => {
    if (end < 0) return;
    parts.push(
      markdown.slice(cursor, start),
      escapeProse(markdown.slice(start, end), math, definitions),
    );
    cursor = end;
    end = -1;
  };
  // Same offsets with every line ending a `\n`.
  visitMarkdownLines(markdown.replace(/\r(?!\n)/g, "\n"), (line, lineStart, code) => {
    if (lineStart !== previousEnd + 1) overFence = false;
    previousEnd = lineStart + line.length;
    if (overFence && code && FENCE.test(line)) ambiguous = true;
    if (TABLE_DELIMITER.test(line) || (!code && HTML_LINE.test(line))) overFence = true;
    // Lines of one paragraph follow each other; blank lines are not visited.
    if (code || lineStart !== end + 1) flush();
    if (code) return;
    if (end < 0) start = lineStart;
    end = lineStart + line.length;
  });
  flush();
  if (ambiguous) return markdown;
  return parts.join("") + markdown.slice(cursor);
}
