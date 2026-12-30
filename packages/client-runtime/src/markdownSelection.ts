import { markdownDefinitionAt } from "@t3tools/shared/markdownChunks";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { inlineCodeRanges, visitMarkdownLines } from "@t3tools/shared/markdownLinks";
import { ascendingRangeLookup, type MarkdownRange } from "@t3tools/shared/markdownRanges";
import { scanRawHtmlAnchors } from "@t3tools/shared/markdownRawHtmlAnchors";
import { decodeHTMLStrict } from "entities";

// GFM tagfilter displays these tags as literal text, including their closing tags.
const literalTag =
  /^<\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)(?=[\s/>])/i;

/** Decode prose only. Code displays entities literally and hidden comments
 * must not compete with visible text for a line number. */
function markdownMatchSource(text: string, notes: MarkdownRange[], hiddenBreaks: number[]) {
  let markdown = maskMarkdownFrontmatter(text).replace(/\r\n?/g, "\n");
  // A link definition's optional title is invisible. Leave footnote definitions
  // available because their prose is rendered at the end of the document.
  const tokens =
    /^ {0,3}\[[^\]\n]+\]:|\\([!-/:-@[-`{-~])|<!--|<\/?[a-z][\w-]*(?:[ \t]+[a-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[ \t]*\/?>|!\[|\]\(|\n(?=[ \t>])|&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gim;
  if (!tokens.test(markdown) && !/~~~|```/.test(markdown)) return markdown;
  tokens.lastIndex = 0;
  let masked = "";
  let copied = 0;
  // Skip a whole image from ![, but only the destination of a link from ](.
  const hiddenLinks = new Map<number, number>();
  const comments = new Map<number, number>();
  const spans = [
    ...inlineCodeRanges(
      markdown,
      (_, from, end, start, image) => {
        hiddenLinks.set(image ? start : from - 1, end);
      },
      (start, end) => comments.set(start, end),
    ),
  ];
  const inCode = ascendingRangeLookup(spans);
  const continuations = new Map<number, number>();
  const definitionStarts = new Set<number>();
  const blocks: MarkdownRange[] = [];
  const rows: MarkdownRange[] = [];
  visitMarkdownLines(
    markdown,
    (line, start, code, boundary, _, columns) => {
      // A reference definition cannot interrupt a paragraph.
      if (!code && boundary === "start" && /^ {0,3}\[/.test(line)) definitionStarts.add(start);
      // The scanner hides block comments through their close or the end of the block.
      // Preserve offsets for the following token scan.
      if (boundary === "fence" || (code && boundary === "start")) {
        masked += markdown.slice(copied, start) + " ".repeat(line.length);
        copied = start + line.length;
      }
      // Container indentation is measured in columns, but tokens use UTF-16 offsets.
      if (!code && start > 0 && inCode(start)) {
        let offset = 0;
        for (let col = 0; col < (columns ?? 0); offset++) {
          col += line[offset] === "\t" ? 4 - (col % 4) : 1;
        }
        // Words strips paragraph indentation after the quote or list prefix too.
        while (line[offset] === " " || line[offset] === "\t") offset++;
        if (offset) continuations.set(start, start + offset);
      }
      if (code && boundary !== "start") blocks.push([start, start + line.length]);
    },
    true,
    (start, end) => rows.push([start, end]),
  );
  if (copied) markdown = masked + markdown.slice(copied);
  // Only documents with possible placeholders need a look ahead for closing anchors.
  const placeholders = new Set<number>();
  if (/<a\s*\/?>/i.test(markdown)) {
    const inCodeBlock = ascendingRangeLookup(blocks);
    const inCodeSpan = ascendingRangeLookup(spans);
    const children: { type: string; value: string; offset: number }[] = [];
    const scan = new RegExp(tokens);
    for (let tag = scan.exec(markdown); tag; tag = scan.exec(markdown)) {
      if (inCodeBlock(tag.index) || inCodeSpan(tag.index)) continue;
      if (tag[0] === "<!--") {
        scan.lastIndex = comments.get(tag.index) ?? scan.lastIndex;
      } else if (tag[0] === "![" || tag[0] === "](") {
        scan.lastIndex = hiddenLinks.get(tag.index) ?? scan.lastIndex;
      } else if (tag[0].startsWith("<") && !literalTag.test(tag[0])) {
        children.push({ type: "raw", value: tag[0], offset: tag.index });
      }
    }
    const { bare } = scanRawHtmlAnchors("raw")({ children });
    for (const child of children) if (bare.has(child)) placeholders.add(child.offset);
  }
  // Words preserves escapes while the current word is a drive path, even on
  // hosts that display it as prose. Scan once rather than backtracking per escape.
  const drives: MarkdownRange[] = [];
  for (const drive of markdown.matchAll(/\b[A-Za-z]:[\\/]\S*/g)) {
    drives.push([drive.index, drive.index + drive[0].length]);
  }
  const inDrive = ascendingRangeLookup(drives);
  const inTable = ascendingRangeLookup(rows);
  const inBlock = ascendingRangeLookup(blocks);
  const inSpan = ascendingRangeLookup(spans);
  let result = "";
  let cursor = 0;
  let note: { start: number; end: number } | undefined;
  // Translate the original end into normalized offsets after processing the note's tokens.
  const finishNote = (offset: number) => {
    if (note && offset >= note.end) {
      notes.push([note.start, result.length + Math.max(0, note.end - cursor)]);
      note = undefined;
    }
  };
  for (let match = tokens.exec(markdown); match; match = tokens.exec(markdown)) {
    finishNote(match.index);
    if (match[0] === "\n") {
      const end = continuations.get(tokens.lastIndex);
      if (end !== undefined) {
        result += markdown.slice(cursor, tokens.lastIndex);
        cursor = tokens.lastIndex = end;
      }
      continue;
    }
    if (inBlock(match.index) || placeholders.has(match.index) || literalTag.test(match[0]))
      continue;
    // GFM unescapes a table separator even inside inline code.
    if (inSpan(match.index) && !(match[1] === "|" && inTable(match.index))) continue;
    result += markdown.slice(cursor, match.index);
    if (match[1] !== undefined) {
      result += inDrive(match.index) ? match[0] : match[1];
    } else if (match[0].trimStart().startsWith("[")) {
      // GFM footnotes, unlike ordinary references, can interrupt prose.
      const definition =
        definitionStarts.has(match.index) || match[0].trimStart().startsWith("[^")
          ? markdownDefinitionAt(markdown, match.index)
          : undefined;
      // Consecutive definitions share a single paragraph in the line scanner.
      if (definition?.type === "definition") definitionStarts.add(definition.end + 1);
      if (definition?.type === "footnoteDefinition") {
        note = { start: result.length, end: definition.end };
      } else if (definition?.type === "definition") {
        tokens.lastIndex = definition.end;
        result += markdown.slice(match.index, definition.end).replace(/[^\n]/g, " ");
      } else {
        result += match[0];
      }
    } else if (match[0] === "](" || match[0] === "![") {
      const end = hiddenLinks.get(match.index);
      if (end === undefined) {
        result += match[0];
      } else {
        result += markdown.slice(match.index, end).replace(/[^\n]/g, " ");
        tokens.lastIndex = end;
      }
    } else if (match[0].startsWith("<")) {
      if (match[0] === "<!--") {
        const end = comments.get(match.index);
        if (end === undefined) result += match[0];
        else tokens.lastIndex = end;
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
  finishNote(markdown.length);
  return result + markdown.slice(cursor);
}

function prepareMarkdown(text: string) {
  const notes: MarkdownRange[] = [];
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
  for (const [start, end] of notes) {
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
