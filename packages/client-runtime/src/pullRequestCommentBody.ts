import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import { markdownWithoutHtmlComments } from "./markdownHtml.ts";

/**
 * A pull request or issue comment as its card shows it: without hidden HTML comments and the
 * blank lines they leave at either end. Empty when the card would show nothing.
 */
export function visibleCommentMarkdown(body: string): string {
  return markdownWithoutHtmlComments(body)
    .replace(/^(?:[ \t]*(?:\r\n?|\n))+/, "")
    .trimEnd();
}

const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/** Lines as a reader counts them: a run of blank lines outside a code fence is one gap. */
function hasMoreLinesThan(text: string, limit: number): boolean {
  let count = 0;
  let fence: string | null = null;
  let blank = false;
  for (const line of text.split(/\r\n?|\n/)) {
    const marker = FENCE.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    }
    const wasBlank = blank;
    blank = fence === null && line.trim() === "";
    if (blank && wasBlank) continue;
    count += 1;
    if (count > limit) return true;
  }
  return false;
}

/** Whether a timeline card collapses `visible`, the result of `visibleCommentMarkdown`. */
export function isLongCommentBody(visible: string, maxLines: number): boolean {
  return visible.length > 450 || hasMoreLinesThan(visible, maxLines);
}

const PREVIEW_LENGTH = 1200;

/** The start of a long comment, which is all a collapsed card has room to draw. */
export function commentPreviewMarkdown(visible: string): string {
  if (visible.length <= PREVIEW_LENGTH) return visible;
  const preview = visible.slice(
    0,
    splitsSurrogatePair(visible, PREVIEW_LENGTH) ? PREVIEW_LENGTH - 1 : PREVIEW_LENGTH,
  );
  // A cut inside an HTML tag would leave its start as text the converter cannot read.
  const tag = preview.lastIndexOf("<");
  return tag > preview.lastIndexOf(">") && /^<[!/a-z]/i.test(preview.slice(tag))
    ? preview.slice(0, tag)
    : preview;
}
