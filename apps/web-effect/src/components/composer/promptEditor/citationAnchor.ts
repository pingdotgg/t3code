import type { ResolvedPos } from "@tiptap/pm/model";

/**
 * The id the prompt gives the citation chip whose comment is open, which its popover anchors to.
 * Draft keys hold separators a selector cannot match, such as NUL, so only their letters stay.
 */
export const citationCommentAnchorId = (draftKey: string | null) =>
  `composer-citation-comment-${(draftKey ?? "draft").replace(/[^A-Za-z0-9_-]/g, "-")}`;

/**
 * Where the citation chip just before the caret starts, or null. Saving a comment leaves the caret
 * past the space after the chip, so a lone space ending its block still counts as at the chip.
 */
export function citationBeforeCaret($from: ResolvedPos): number | null {
  const $end =
    $from.pos === $from.end() && $from.nodeBefore?.text === " "
      ? $from.doc.resolve($from.pos - 1)
      : $from;
  const citation = $end.nodeBefore;
  return citation?.type.name === "composer-citation" ? $end.pos - citation.nodeSize : null;
}
