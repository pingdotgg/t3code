import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";

// Anything markdown would draw differently from plain text: inline syntax, links and bare URLs,
// mail addresses, model mentions, list items, setext underlines and rules, indented code.
const MARKDOWN_HINT =
  /[`*_~[\]<>#|\\$&@]|:\/\/|www\.|model:|^[ \t]*(?:[-+]|\d+[.)])[ \t]|^[ \t]*[-=]+[ \t]*$|^(?: {4}|\t)/im;
const MARKDOWN_SYNTAX = /[\\`*_~[\]<>#|&$]/g;
// A label is literal text, so one that opens like a list item (`1. `, `- `) has that marker escaped.
const LIST_MARKER = /^(\s*)(?:(\d+)([.)])|([-+]))(?=\s)/;
// Also a fence inside a blockquote or a list item.
const FENCE = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?[ \t>]*(`{3,}|~{3,})/;
// Also inside a blockquote, where the indent follows the `>` markers.
const INDENTED_CODE = /^(?:[ \t]{0,3}>[ \t]?)*(?: {4}|\t)/;
const MAX_CACHED = 256;

const cache = new Map<string, string>();

/**
 * apps/mobile's `preserveSoftBreaks`: a line break the user typed stays a line break. The native
 * view has no such parser flag, so each soft break gets the two trailing spaces of a hard one.
 */
function withHardBreaks(markdown: string): string {
  if (!markdown.includes("\n")) return markdown;
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  let fence: string | null = null;
  let inCodeSpan = false;
  for (let index = 0; index < lines.length - 1; index += 1) {
    const line = lines[index]!;
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      // A closing fence is the marker alone: text after it makes the line code.
      if (
        marker !== undefined &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        line.trimEnd().endsWith(marker) &&
        line.indexOf(marker) + marker.length === line.trimEnd().length
      ) {
        fence = null;
      }
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    // Code keeps its lines as typed: trailing spaces there would become part of the code.
    if (INDENTED_CODE.test(line)) continue;
    if (line.trim() === "") {
      inCodeSpan = false;
      continue;
    }
    // A code span left open on a line runs on: its line breaks are part of its text.
    const wasInCodeSpan = inCodeSpan;
    if ((line.match(/`+/g)?.length ?? 0) % 2 === 1) inCodeSpan = !inCodeSpan;
    if (wasInCodeSpan || inCodeSpan) continue;
    if (lines[index + 1]!.trim() === "" || line.endsWith("\\")) continue;
    lines[index] = `${line}  `;
  }
  return lines.join("\n");
}

/**
 * A user message as the markdown its bubble renders, or null when plain text draws the same and
 * the bubble keeps its cheaper text node. `source` is the message's text and `shown` what the
 * bubble shows as plain text; context references read as their labels in both.
 */
export function userMessageMarkdown(source: string, shown: string): string | null {
  if (!MARKDOWN_HINT.test(shown)) return null;
  let markdown = cache.get(source);
  if (markdown === undefined) {
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    markdown = withHardBreaks(
      assistantCitationsToPlainText(
        replaceComposerContextReferences(source, (reference) =>
          (reference.label || reference.kind)
            .replace(MARKDOWN_SYNTAX, "\\$&")
            .replace(LIST_MARKER, (_, space: string, digits = "", dot = "", bullet = "") =>
              bullet === "" ? `${space}${digits}\\${dot}` : `${space}\\${bullet}`,
            ),
        ),
      )
        // Leading blank lines go, but not the indent that makes a first line code.
        .replace(/^(?:[ \t]*\n)+/, "")
        .trimEnd(),
    );
    cache.set(source, markdown);
  }
  return markdown;
}
