import { githubHeadingSlug } from "./markdownFragments";

// Footnotes, raw HTML, container directives and display math can tie blocks together.
const DOCUMENT_WIDE_SYNTAX = /^ {0,3}(?:<[A-Za-z!?/]|:::|\$\$|\\\[)|\[\^/m;
// Link definitions apply document-wide, even inside quotes or list items and with multiline labels.
const REFERENCE_DEFINITION_PATTERN =
  /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*\[(?:\\[\s\S]|[^[\]\\])+\]:/m;
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_PATTERN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
const hasFenceMarker = (text: string) => text.includes("```") || text.includes("~~~");
// Raw HTML that closes or scopes a paragraph in wordsHast can stay open past the next blank line.
const UNCLOSED_HTML_PATTERN =
  /<(?:address|applet|article|aside|blockquote|button|caption|center|d[dlt]|details|dialog|dir|div|fieldset|fig(?:caption|ure)|footer|form|h[1-6]|header|hgroup|hr|li|listing|main|marquee|menu|nav|object|ol|p|plaintext|pre|search|section|summary|t[dh]|table|template|ul|xmp)(?![\w:-])/i;
const BLANK_LINE_PATTERN = /^[ \t]*$/;
// After a blank line these still continue the previous block: a list item or indented content.
const CONTINUATION_PATTERN = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
// Claude insight fences render as one callout, so they stay in one block until the closing rule.
const INSIGHT_OPEN_PATTERN = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSE_PATTERN = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;
// An ATX heading, also inside a list item or blockquote; group 1 is its text with any closing
// sequence, which atxHeadingText strips.
const ATX_HEADING_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*#{1,6}(?:[ \t]+(.*))?$/s;
// Setext headings may span a paragraph and containers, so leave their parsing to the renderer.
const SETEXT_UNDERLINE_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(?:=+|-+)[ \t]*$/;

const isSpaceOrTab = (char: string | undefined) => char === " " || char === "\t";

// Strips trailing whitespace and the closing #s in one pass; a regex for it backtracks quadratically
// on long runs of spaces, and this runs on every streamed update.
function atxHeadingText(line: string): string | undefined {
  const text = ATX_HEADING_PATTERN.exec(line)?.[1];
  if (text === undefined) return undefined;
  let end = text.length;
  while (isSpaceOrTab(text[end - 1])) end--;
  let hashStart = end;
  while (text[hashStart - 1] === "#") hashStart--;
  if (hashStart < end && (hashStart === 0 || isSpaceOrTab(text[hashStart - 1]))) {
    end = hashStart;
    while (isSpaceOrTab(text[end - 1])) end--;
  }
  return text.slice(0, end);
}

// An odd run of backslashes escapes one backtick of an opening run; a closing run is never escaped.
function stripCodeSpans(line: string): string {
  const runEndByLength = new Map<number, number>();
  const spanEndByOpen = new Map<number, number>();
  for (const { 0: ticks, index } of Array.from(line.matchAll(/`+/g)).reverse()) {
    let slashes = 0;
    while (line[index - slashes - 1] === "\\") slashes++;
    const open = index + (slashes % 2);
    const spanEnd = runEndByLength.get(index + ticks.length - open);
    if (spanEnd !== undefined) spanEndByOpen.set(open, spanEnd);
    runEndByLength.set(ticks.length, index + ticks.length);
  }
  let kept = "";
  let from = 0;
  for (const [open, spanEnd] of Array.from(spanEndByOpen).reverse()) {
    if (open < from) continue;
    kept += line.slice(from, open);
    from = spanEnd;
  }
  return kept + line.slice(from);
}

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders exactly as it
 * would inside the whole text. Returns null when the text uses syntax that spans blocks, such as
 * headings with the same slug, whose ids are numbered across the whole text.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  // remark-parse strips a leading BOM before recognizing the first heading.
  if (text.startsWith("\ufeff") || text.includes("\r")) return null;
  const hasMarkers = DOCUMENT_WIDE_SYNTAX.test(text);
  const mayHaveHtml = text.includes("<");
  // Words rewrites insights as blockquotes, which can change the indentation of a fence.
  let onlyInFences =
    (hasMarkers || mayHaveHtml) && hasFenceMarker(text) && !text.includes("★ Insight");
  if (hasMarkers && !onlyInFences) return null;
  if (REFERENCE_DEFINITION_PATTERN.test(text)) return null;
  const blocks: string[] = [];
  let blockStart = 0;
  let lineStart = 0;
  let fence: string | null = null;
  let fenceIndent = 0;
  let afterBlankLine = false;
  let insightIndent: string | null = null;
  const headingKeys = new Set<string>();
  let hasFormattedHeading = false;
  const needsWholeHeading = (headingText: string | undefined) => {
    if (headingText === undefined) return false;
    // Simple code and bold identifiers keep the same slug because it drops backticks and stars.
    const remainingSyntax = headingText.replace(/`[\w.-]+`|\*\*[a-zA-Z0-9.-]+\*\*/g, "x");
    if (mayHaveHtml && remainingSyntax !== headingText) hasFormattedHeading = true;
    if (/[`*_~[\]<&\\!$]|:(?!\s|$)/.test(remainingSyntax)) return true;
    const key = githubHeadingSlug(headingText);
    if (!key) return false;
    if (headingKeys.has(key)) return true;
    headingKeys.add(key);
    return false;
  };
  const headingNeedsWholeDocument = (line: string, mayUnderline = true) =>
    (mayUnderline && SETEXT_UNDERLINE_PATTERN.test(line)) ||
    needsWholeHeading(atxHeadingText(line));
  // Only a line right after paragraph text can underline it; elsewhere "---" is a thematic break.
  let afterContentLine = false;
  // A code span can wrap lines, so raw HTML a line's spans seem to hide is rechecked per paragraph.
  let paragraphStart = 0;
  let paragraphHasHtml = false;
  for (const line of text.split("\n")) {
    const opener = FENCE_PATTERN.exec(line)?.[1];
    const mayUnderline = afterContentLine;
    afterContentLine = false;
    if (fence !== null) {
      // A line left of an indented fence may end the list item holding it, which isn't tracked.
      if (/\S/.test(line.slice(0, fenceIndent))) {
        const rest = text.slice(lineStart).split("\n");
        for (const restLine of rest) {
          if (headingNeedsWholeDocument(restLine)) return null;
        }
        break;
      }
      if (
        opener &&
        opener[0] === fence[0] &&
        opener.length >= fence.length &&
        BLANK_LINE_PATTERN.test(line.slice(line.indexOf(opener) + opener.length))
      ) {
        fence = null;
      }
    } else if (insightIndent !== null && INSIGHT_CLOSE_PATTERN.exec(line)?.[1] === insightIndent) {
      insightIndent = null;
      afterBlankLine = false;
    } else if (BLANK_LINE_PATTERN.test(line)) {
      afterBlankLine = true;
    } else {
      // Only trust flush-left fences. A list can open one on its marker line and close
      // it at a different indentation. Raw HTML outside code can supply ids or span blocks.
      if (
        onlyInFences &&
        (line.includes("<") || ((!opener || line.startsWith(" ")) && hasFenceMarker(line)))
      ) {
        onlyInFences = false;
      }
      if (hasMarkers && (!onlyInFences || DOCUMENT_WIDE_SYNTAX.test(line))) return null;
      if (headingNeedsWholeDocument(line, mayUnderline)) return null;
      if (UNCLOSED_HTML_PATTERN.test(line)) {
        if (UNCLOSED_HTML_PATTERN.test(stripCodeSpans(line))) return null;
        paragraphHasHtml = true;
      }
      afterContentLine = opener === undefined;
      if (
        afterBlankLine &&
        insightIndent === null &&
        lineStart > blockStart &&
        !CONTINUATION_PATTERN.test(line) &&
        // A block starting with a BOM would treat it as the document's leading one.
        !line.startsWith("\ufeff")
      ) {
        blocks.push(text.slice(blockStart, lineStart));
        blockStart = lineStart;
      }
      afterBlankLine = false;
      const insightOpener = INSIGHT_OPEN_PATTERN.exec(line)?.[1];
      if (insightIndent === null) insightIndent = insightOpener ?? null;
      // The renderer skips an opener that isn't a quote's first line and may open this one instead.
      else if (insightOpener !== undefined && insightOpener !== insightIndent) return null;
      fence = opener ?? null;
      if (opener) fenceIndent = line.indexOf(opener);
    }
    if (!afterContentLine) {
      if (
        paragraphHasHtml &&
        UNCLOSED_HTML_PATTERN.test(stripCodeSpans(text.slice(paragraphStart, lineStart)))
      )
        return null;
      paragraphHasHtml = false;
      paragraphStart = lineStart + line.length + 1;
    }
    lineStart += line.length + 1;
  }
  if (hasFormattedHeading && !onlyInFences) return null;
  blocks.push(text.slice(blockStart));
  return blocks;
}
