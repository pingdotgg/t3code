import { inlineCodeRanges, visitMarkdownLines } from "@t3tools/shared/markdownLinks";
import { ascendingRangeLookup, type MarkdownRange } from "@t3tools/shared/markdownRanges";
import { decodeHTMLStrict } from "entities";

/** Decode prose only. Code displays entities literally and hidden comments
 * must not compete with visible text for a line number. */
function markdownMatchSource(text: string) {
  const markdown = text.replace(/\r\n?/g, "\n");
  // A link definition's optional title is invisible. Leave footnote definitions
  // available because their prose is rendered at the end of the document.
  const tokens =
    /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*\S+(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*$|\\([!-/:-@[-`{-~])|<!--|&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gim;
  let match = tokens.exec(markdown);
  if (!match) return markdown;
  const blocks: MarkdownRange[] = [];
  visitMarkdownLines(
    markdown,
    (line, start, code, boundary) => {
      // The scanner marks block comments as code with a start boundary.
      // Leave them to the masking pass below, including any fences inside.
      if (code && boundary !== "start") blocks.push([start, start + line.length]);
    },
    true,
  );
  const inBlock = ascendingRangeLookup(blocks);
  const inSpan = ascendingRangeLookup([...inlineCodeRanges(markdown)]);
  let result = "";
  let cursor = 0;
  for (; match; match = tokens.exec(markdown)) {
    if (inBlock(match.index) || inSpan(match.index)) continue;
    result += markdown.slice(cursor, match.index);
    if (match[1] !== undefined) {
      result += match[1];
    } else if (match[0].trimStart().startsWith("[")) {
      result += " ";
    } else if (match[0] === "<!--") {
      const end = markdown.indexOf("-->", match.index + 2);
      tokens.lastIndex = end < 0 ? markdown.length : end + 3;
      result += markdown.slice(match.index, tokens.lastIndex).replace(/[^\n]/g, " ");
    } else {
      result += decodeHTMLStrict(match[0]).replace(/[\r\n]/g, " ");
    }
    cursor = tokens.lastIndex;
  }
  return result + markdown.slice(cursor);
}

/** Match text runs in reading order. A passage has a reliable source line only when
 * walking from both ends agrees, including the context around repeated passages. */
export function matchMarkdownSelection(
  text: string,
  runs: readonly string[],
  first: number,
  last: number,
) {
  // Entities and soft breaks in inline code can render exactly like a literal
  // elsewhere. Keep line breaks in the decoded copy for line numbers and use
  // the same offsets in its space-folded counterpart for matching.
  const source = markdownMatchSource(text);
  const shown = source.includes("`") ? source.replaceAll("\n", " ") : source;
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
    if (right < 0 || (i === first && right !== start) || (i === last && right !== end)) return null;
  }
  return { source, start, end: end + runs[last]!.length };
}
