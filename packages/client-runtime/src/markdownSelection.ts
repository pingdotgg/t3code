import {
  inlineCodeRanges,
  markdownLinkDestinationScanner,
  visitMarkdownLines,
} from "@t3tools/shared/markdownLinks";
import { ascendingRangeLookup, type MarkdownRange } from "@t3tools/shared/markdownRanges";
import { decodeHTMLStrict } from "entities";

/** Decode prose only. Code displays entities literally and hidden comments
 * must not compete with visible text for a line number. */
function markdownMatchSource(text: string, notes: number[], hiddenBreaks: number[]) {
  const markdown = text.replace(/\r\n?/g, "\n");
  // A link definition's optional title is invisible. Leave footnote definitions
  // available because their prose is rendered at the end of the document.
  const tokens =
    /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?=\S)|\\([!-/:-@[-`{-~])|^( {0,3}\[\^[^\]\n]+\]:)|<!--|<\/?[a-z][\w-]*(?:[ \t]+[a-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[ \t]*\/?>|\]\(|\n(?=[ \t>])|&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gim;
  let match = tokens.exec(markdown);
  if (!match) return markdown;
  const links = new Map<number, number>();
  const spans = [...inlineCodeRanges(markdown, (_, start, end) => links.set(start, end))];
  const inCode = ascendingRangeLookup(spans);
  const continuations = new Map<number, number>();
  const blocks: MarkdownRange[] = [];
  const rows: MarkdownRange[] = [];
  visitMarkdownLines(
    markdown,
    (line, start, code, boundary, _, columns) => {
      // Container indentation is measured in columns, but tokens use UTF-16 offsets.
      if (columns && inCode(start) && markdown[start - 1] === "\n") {
        let offset = 0;
        for (let col = 0; col < columns; offset++) {
          col += line[offset] === "\t" ? 4 - (col % 4) : 1;
        }
        continuations.set(start, start + offset);
      }
      // The scanner marks block comments as code with a start boundary.
      // Leave them to the masking pass below, including any fences inside.
      if (code && boundary !== "start") blocks.push([start, start + line.length]);
    },
    true,
    (start, end) => rows.push([start, end]),
  );
  const inTable = ascendingRangeLookup(rows);
  const inBlock = ascendingRangeLookup(blocks);
  const inSpan = ascendingRangeLookup(spans);
  let result = "";
  let cursor = 0;
  for (; match; match = tokens.exec(markdown)) {
    if (match[0] === "\n") {
      const end = continuations.get(tokens.lastIndex);
      if (end !== undefined) {
        result += markdown.slice(cursor, tokens.lastIndex);
        cursor = tokens.lastIndex = end;
      }
      continue;
    }
    if (inBlock(match.index)) continue;
    // GFM unescapes a table separator even inside inline code.
    if (inSpan(match.index) && !(match[1] === "|" && inTable(match.index))) continue;
    result += markdown.slice(cursor, match.index);
    if (match[1] !== undefined) {
      result += match[1];
    } else if (match[2] !== undefined) {
      notes.push(result.length);
    } else if (match[0].trimStart().startsWith("[")) {
      // Reference definitions share the destination and optional title syntax of
      // inline links. A partial match leaves the whole line visible as prose.
      const newline = markdown.indexOf("\n", tokens.lastIndex);
      const end = newline < 0 ? markdown.length : newline;
      const link = `(${markdown.slice(tokens.lastIndex, end)})`;
      if (markdownLinkDestinationScanner(link)(0)?.end === link.length) {
        tokens.lastIndex = end;
        result += " ";
      } else {
        result += match[0];
      }
    } else if (match[0] === "](") {
      // A hidden destination or title must not compete with visible prose.
      const end = links.get(match.index + 1);
      if (end === undefined) {
        result += match[0];
      } else {
        result += "]" + markdown.slice(match.index + 1, end).replace(/[^\n]/g, " ");
        tokens.lastIndex = end;
      }
    } else if (match[0].startsWith("<")) {
      if (match[0] === "<!--") {
        const end = markdown.indexOf("-->", match.index + 2);
        tokens.lastIndex = end < 0 ? markdown.length : end + 3;
      }
      // Adjacent text nodes merge without a separator. Keep the omitted line
      // breaks at their join so a selection still maps to the original lines.
      for (let i = match.index; i < tokens.lastIndex; i++) {
        if (markdown[i] === "\n") hiddenBreaks.push(result.length);
      }
    } else {
      result += decodeHTMLStrict(match[0]).replace(/[\r\n]/g, " ");
    }
    cursor = tokens.lastIndex;
  }
  return result + markdown.slice(cursor);
}

function prepareMarkdown(text: string) {
  const notes: number[] = [];
  const hiddenBreaks: number[] = [];
  const source = markdownMatchSource(text, notes, hiddenBreaks);
  // Preserve offsets for line numbers even when inline code folds a soft break.
  const shown = source.includes("`") ? source.replaceAll("\n", " ") : source;
  if (!notes.length) return { source, hiddenBreaks, body: shown, footer: "" };

  // Footnotes render after the body, in reference order. Never let a definition
  // satisfy a body run (or vice versa), even when their text is identical.
  let body = "";
  let footer = "";
  let cursor = 0;
  const definition = /[^\n]*(?:\n(?:[ \t]*\n)*(?: {4}|\t)[^\n]*)*/y;
  for (const start of notes) {
    definition.lastIndex = start;
    definition.exec(source);
    const end = definition.lastIndex;
    body += shown.slice(cursor, start) + " ".repeat(end - start);
    footer += " ".repeat(start - cursor) + shown.slice(start, end);
    cursor = end;
  }
  return { source, hiddenBreaks, body: body + shown.slice(cursor), footer };
}

/** One lazy cache per preview. Selection, scrolling and submission reuse the same source. */
export function createMarkdownSelectionMatcher() {
  let cached: { text: string; prepared: ReturnType<typeof prepareMarkdown> } | undefined;
  return (
    text: string,
    runs: readonly string[],
    first: number,
    last: number,
    footnote: boolean,
  ) => {
    if (cached?.text !== text) cached = { text, prepared: prepareMarkdown(text) };
    const { source, hiddenBreaks, body, footer } = cached.prepared;
    const shown = footnote ? footer : body;
    // Both directions must agree, including the context around repeated passages.
    let left = 0;
    let start = -1;
    let end = -1;
    for (let i = 0; i <= last; i++) {
      const run = runs[i]!;
      const offset = shown.indexOf(run, left);
      if (offset < 0) return null;
      if (i === first) start = offset;
      if (i === last) end = offset;
      left = offset + run.length;
    }
    let right = shown.length;
    for (let i = runs.length - 1; i >= first; i--) {
      const run = runs[i]!;
      if (right < run.length) return null;
      right = shown.lastIndexOf(run, right - run.length);
      if (right < 0 || (i === first && right !== start) || (i === last && right !== end))
        return null;
    }
    end += runs[last]!.length;
    let startLine = 1;
    let endLine = 1;
    for (const offset of hiddenBreaks) {
      if (offset >= end) break;
      if (offset <= start) startLine++;
      endLine++;
    }
    for (let i = source.indexOf("\n"); i >= 0 && i < end; i = source.indexOf("\n", i + 1)) {
      if (i < start) startLine++;
      endLine++;
    }
    return { startLine, endLine };
  };
}
