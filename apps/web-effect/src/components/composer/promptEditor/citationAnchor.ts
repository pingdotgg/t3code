/**
 * The id the prompt gives the citation chip whose comment is open, which its popover anchors to.
 * Draft keys hold separators a selector cannot match, such as NUL, so only their letters stay.
 */
export const citationCommentAnchorId = (draftKey: string | null) =>
  `composer-citation-comment-${(draftKey ?? "draft").replace(/[^A-Za-z0-9_-]/g, "-")}`;
