import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";

// Anything markdown would draw differently from plain text: inline syntax, links and bare URLs,
// mail addresses, list items, setext underlines and rules, indented code.
const MARKDOWN_HINT =
  /[`*_~[\]<>#|\\$&@]|:\/\/|www\.|^[ \t]*(?:[-+]|\d+[.)])[ \t]|^[ \t]*[-=]+[ \t]*$|^(?: {4}|\t)/im;
const MARKDOWN_SYNTAX = /[\\`*_~[\]<>#|&$]/g;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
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
  for (let index = 0; index < lines.length - 1; index += 1) {
    const line = lines[index]!;
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    if (line.trim() === "" || lines[index + 1]!.trim() === "" || line.endsWith("\\")) continue;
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
          (reference.label || reference.kind).replace(MARKDOWN_SYNTAX, "\\$&"),
        ),
      ).trim(),
    );
    cache.set(source, markdown);
  }
  return markdown;
}
