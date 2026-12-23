import { visitMarkdownLines } from "./markdownLinks.ts";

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

// Lines that may be rows, items or headings of their own, which code and formulas cannot leave.
const OWN_LINES = /\||^[ \t>]*#|\n[ \t]*(?:[-+*>#=]|\d+[.)])/;
const VERBATIM_TOKEN = /\\[^]|`+|\$+/g;
const AFTER_WORD = /[^\s\p{P}\p{S}]$/u;
const BEFORE_WORD = /^[^\s\p{P}\p{S}]/u;

/** Where the formula opened before `from` ends, or -1; a doubled backslash escapes the closer. */
function bracketFormulaEnd(text: string, from: number, closer: string): number {
  for (let at = text.indexOf("\\", from); at >= 0; at = text.indexOf("\\", at + 2))
    if (text[at + 1] === closer) return at + 2;
  return -1;
}

/**
 * Code spans and formulas in the order md4c resolves them, sorted by start. From `limit` on it is
 * unclear which they are: backticks after a backslash, or a range that would leave its row or item.
 */
function verbatimRanges(text: string, math: boolean) {
  const ranges: Array<readonly [start: number, end: number]> = [];
  let limit = text.length;
  const ownLines = OWN_LINES.test(text);
  const add = (start: number, end: number, code: boolean) => {
    const range = text.slice(start, end);
    if (ownLines && (range.includes("\n") || (!code && range.includes("|"))))
      limit = Math.min(limit, start);
    ranges.push([start, end]);
  };
  const runs = new Map<number, { starts: number[]; next: number }>();
  for (const { 0: run, index } of text.matchAll(/`+/g)) {
    const known = runs.get(run.length);
    if (known) known.starts.push(index);
    else runs.set(run.length, { starts: [index], next: 0 });
  }
  const unclosed = new Set<string>();
  // Only the latest `$` can pair, and a pair drops the ones before it.
  let dollar: { readonly start: number; readonly length: number } | undefined;
  let at = 0;
  while (at < limit) {
    VERBATIM_TOKEN.lastIndex = at;
    const token = VERBATIM_TOKEN.exec(text);
    if (!token) break;
    const start = token.index;
    const { length } = token[0];
    at = start + length;
    if (token[0][0] === "`") {
      const { starts, next } = runs.get(length)!;
      let closer = next;
      while (closer < starts.length && starts[closer]! < at) closer += 1;
      runs.get(length)!.next = closer;
      // Without a partner, as while a span streams in, backticks are text.
      if (closer < starts.length) add(start, (at = starts[closer]! + length), true);
    } else if (token[0][1] === "`") {
      limit = Math.min(limit, start);
    } else if (!math) {
      continue;
    } else if (token[0] === "\\(" || token[0] === "\\[") {
      const closer = token[0] === "\\(" ? ")" : "]";
      const end = unclosed.has(closer) ? -1 : bracketFormulaEnd(text, at, closer);
      if (end < 0) unclosed.add(closer);
      else add(start, (at = end), false);
    } else if (token[0][0] === "$" && length <= 2) {
      const closes = !BEFORE_WORD.test(text.slice(at, at + 2));
      if (closes && dollar?.length === length) {
        add(dollar.start, at, false);
        dollar = undefined;
      } else if (!AFTER_WORD.test(text.slice(Math.max(0, start - 2), start))) {
        dollar = { start, length };
      }
    }
  }
  // A `$` still open there may close after it.
  if (dollar && limit < text.length) limit = Math.min(limit, dollar.start);
  return { ranges: ranges.sort((a, b) => a[0] - b[0]), limit };
}

// Code to md4c that the line scan may call prose: a list item's first line, or after a table row.
const INDENTED_ITEM = /^[ \t>]*(?:[-+*]|\d+[.)])(?: {5}| *\t)/m;
const INDENTED_LINE = /\n[ >]*(?: {4}|\t)/;
// An HTML block runs to a blank line, over a fence the line scan would see open there.
const HTML_LINE = /^[ \t>]*<\/?[a-z][a-z\d-]*[\s/>]/i;
// The one tag the renderer reads, as a player for its `src`; it draws the others as text.
const VIDEO = /<video\b/i;
const FENCE = /`{3}|~{3}/;
// A table runs to a blank line too.
const TABLE_DELIMITER = /^[ \t>]*(?:\|[ \t]*)?:?-+:?[ \t]*\|[-:| \t\r]*$/;

// `<url>`, link destinations and bare URLs, or a single tilde outside them.
const TOKEN =
  /<[^<>\s]*>|\]\((?:[^()\\\n]|\\.|\([^()\n]*\))*\)|(?<!<)(?:https?:\/\/|www\.)[^\s<]*|(?<![~\\])~(?!~)/g;
// With link definitions, a label is also what the definition is looked up by.
const TOKEN_OR_LABEL = new RegExp(`\\[[^[\\]\\n]*\\](?!\\()|${TOKEN.source}`, "g");

function escapeProse(text: string, math: boolean, definitions: boolean): string {
  if (!mayStrike(text) || VIDEO.test(text)) return text;
  const row = text.indexOf("|");
  if (INDENTED_ITEM.test(text) || (row >= 0 && INDENTED_LINE.test(text.slice(row)))) return text;
  const { ranges, limit } = verbatimRanges(text, math);
  const parts: string[] = [];
  let cursor = 0;
  let range = 0;
  const tokens = definitions ? TOKEN_OR_LABEL : TOKEN;
  tokens.lastIndex = 0;
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const { index } = token;
    if (index >= limit) break;
    while (range < ranges.length && ranges[range]![1] <= index) range += 1;
    if (range < ranges.length && ranges[range]![0] <= index) {
      tokens.lastIndex = ranges[range]![1];
    } else if (token[0] === "~") {
      parts.push(text.slice(cursor, index), "&#126;");
      cursor = index + 1;
    }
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
  // Same offsets with every line ending a `\n`.
  const source = markdown.replace(/\r(?!\n)/g, "\n");
  const definitions = source.includes("]:");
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
      source.slice(cursor, start),
      escapeProse(source.slice(start, end), math, definitions),
    );
    cursor = end;
    end = -1;
  };
  visitMarkdownLines(source, (line, lineStart, code) => {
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
  return parts.join("") + source.slice(cursor);
}
