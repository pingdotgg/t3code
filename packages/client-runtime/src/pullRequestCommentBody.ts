import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import { markdownHtmlTags, markdownWithHtml, markdownWithoutHtmlComments } from "./markdownHtml.ts";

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
function* readerLines(text: string): Generator<string> {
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
    if (!(blank && wasBlank)) yield line;
  }
}

function hasMoreLinesThan(text: string, limit: number): boolean {
  let count = 0;
  for (const _ of readerLines(text)) {
    count += 1;
    if (count > limit) return true;
  }
  return false;
}

/**
 * A comment for a view that draws a plain string, such as a diff's inline annotation: the
 * Markdown the comment's card renders, so both show the same words, numbers and `~~` marks,
 * without the gaps that removed HTML leaves.
 */
export function commentPreviewText(body: string): string {
  return [...readerLines(visibleCommentMarkdown(markdownWithHtml(body)))].join("\n");
}

/** Whether a timeline card collapses `visible`, the result of `visibleCommentMarkdown`. */
export function isLongCommentBody(visible: string, maxLines: number): boolean {
  return visible.length > 450 || hasMoreLinesThan(visible, maxLines);
}

const PREVIEW_LENGTH = 1200;

/** The start of a long comment, which is all a collapsed card has room to draw. */
export function commentPreviewMarkdown(visible: string): string {
  if (visible.length <= PREVIEW_LENGTH) return visible;
  const end = splitsSurrogatePair(visible, PREVIEW_LENGTH) ? PREVIEW_LENGTH - 1 : PREVIEW_LENGTH;
  // Half an HTML tag is not HTML to the converter, which would draw it as text. Tags in code
  // are text already and stay.
  const cut = markdownHtmlTags(visible).find(
    (tag) => tag.index < end && tag.index + tag[0].length > end,
  );
  return visible.slice(0, cut?.index ?? end);
}
