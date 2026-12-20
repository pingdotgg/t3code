import { isInsideMarkdownCode } from "@t3tools/shared/composerContextReferences";

import { inlineMarkdownUnitMarks } from "./richText.ts";

const FENCE_LINE = /^[ \t>]*(?:`{3,}|~{3,})[ \t\r]*$/;
const STYLED_DELIMITER = /[*~`]/;

export function leadingBoundary(prompt: string, start: number): "" | " " | "\n" {
  // Text after a closing fence on its line keeps the code block open and swallows the chip.
  const lineStart = prompt.lastIndexOf("\n", start - 1) + 1;
  const line = prompt.slice(lineStart, start);
  if (FENCE_LINE.test(line)) {
    // A closing fence's code range also covers its trailing whitespace.
    const fenceEnd = start + prompt.slice(start).search(/[^ \t\r]|$/);
    if (!isInsideMarkdownCode(prompt, fenceEnd)) return "\n";
  }
  const prev = prompt[start - 1] ?? " ";
  if (/\s/.test(prev)) return "";
  if (STYLED_DELIMITER.test(prev)) {
    const lineEnd = prompt.indexOf("\n", start);
    const marks = inlineMarkdownUnitMarks(
      prompt.slice(lineStart, lineEnd === -1 ? undefined : lineEnd),
    );
    const at = start - lineStart;
    if (marks[at - 1] === null && marks[at]?.length) {
      let before = at - 1;
      while (before >= 0 && marks[before] === null) before -= 1;
      const outer = marks[before] ?? [];
      if (
        /\s/.test(prompt[lineStart + before] ?? " ") &&
        marks[at].some((mark) => !outer.includes(mark)) &&
        !isInsideMarkdownCode(prompt, lineStart)
      ) {
        return "";
      }
    }
  }
  return " ";
}
