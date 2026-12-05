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
// The second prefix run belongs to the list marker, so the two cannot share a line of `>`.
const FENCE = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+[ \t>]*)?(`{3,}|~{3,})/;
// Also inside a blockquote, where the indent follows the `>` markers.
const INDENTED_CODE = /^(?:[ \t]{0,3}>[ \t]?)*(?: {4}|\t)/;
// A code span: a backtick run that is not escaped, up to the same run within its paragraph.
const CODE_SPAN = /(?<![\\`])(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)/g;
// A `$skill` mention under any currency sign, as apps/mobile recognises them.
const SKILL_MENTION = /\p{Sc}[A-Za-z0-9]/u;
const MAX_CACHED = 256;

/** Where the line breaks inside code spans are: an unmatched or escaped backtick opens none. */
function codeSpanBreaks(text: string): ReadonlySet<number> {
  const breaks = new Set<number>();
  if (!text.includes("`")) return breaks;
  for (const span of text.matchAll(CODE_SPAN)) {
    for (let at = span[0].indexOf("\n"); at >= 0; at = span[0].indexOf("\n", at + 1)) {
      breaks.add(span.index + at);
    }
  }
  return breaks;
}

const cache = new Map<string, string>();

/**
 * apps/mobile's `preserveSoftBreaks`: a line break the user typed stays a line break. The native
 * view has no such parser flag, so each soft break gets the two trailing spaces of a hard one.
 */
function withHardBreaks(markdown: string): string {
  if (!markdown.includes("\n")) return markdown;
  const text = markdown.replaceAll("\r\n", "\n");
  const lines = text.split("\n");
  const inCodeSpan = codeSpanBreaks(text);
  let fence: string | null = null;
  let inParagraph = false;
  let lineEnd = -1;
  for (let index = 0; index < lines.length - 1; index += 1) {
    const line = lines[index]!;
    lineEnd += line.length + 1;
    // An indent makes code only where a paragraph is not already running: there it continues it.
    const indentedCode: boolean = fence === null && !inParagraph && INDENTED_CODE.test(line);
    inParagraph = fence === null && !indentedCode && line.trim() !== "";
    // Indented code is code even when it reads like a fence.
    const marker: string | undefined = indentedCode ? undefined : FENCE.exec(line)?.[1];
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
      inParagraph = false;
      continue;
    }
    // Code keeps its lines as typed: trailing spaces there would become part of the code.
    if (indentedCode) continue;
    // A line break inside a code span is part of the span's text.
    if (inCodeSpan.has(lineEnd)) continue;
    if (line.trim() === "" || lines[index + 1]!.trim() === "") continue;
    // An odd run of trailing backslashes is already a hard break; an even one is literal text.
    if ((/\\+$/.exec(line)?.[0].length ?? 0) % 2 === 1) continue;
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
  if (!MARKDOWN_HINT.test(shown) && !SKILL_MENTION.test(shown)) return null;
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
