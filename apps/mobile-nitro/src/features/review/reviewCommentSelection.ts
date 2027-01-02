import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import * as Atom from "effect/reactivity/Atom";

import type { ReviewInlineComment } from "./nativeReviewDiffAdapter.ts";
import type { ReviewRenderableLineRow } from "./reviewModel.ts";
import type { PendingReviewComment } from "../../state/reviewComments.ts";

export type ThreadReviewCommentTarget = ReviewCommentTarget<ReviewRenderableLineRow>;

/** The first line of a range picked with a long press, waiting for its other end. */
export interface PendingReviewCommentRange extends Pick<
  ThreadReviewCommentTarget,
  "sectionId" | "sectionTitle" | "filePath" | "lines" | "baseFileId"
> {
  readonly lineIndex: number;
  readonly rowId: string;
}

/** The thread and section a selection was made in, and the content reference it was made over. */
export interface ReviewCommentSelectionScope {
  readonly key: string;
  /** Compared by `===`: a git section's diff hash, a turn's diff, or a file's text. */
  readonly content: string | null;
}

export function isSameReviewCommentSelectionScope(
  a: ReviewCommentSelectionScope | null,
  b: ReviewCommentSelectionScope | null,
): boolean {
  return a !== null && b !== null && a.key === b.key && a.content === b.content;
}

/**
 * apps/mobile's line selection. `scope` names the thread, section and diff it was made over, so
 * a selection from another section or an older diff reads as empty.
 */
export interface ReviewCommentSelection {
  readonly scope: ReviewCommentSelectionScope | null;
  readonly target: ThreadReviewCommentTarget | null;
  readonly pending: PendingReviewCommentRange | null;
}

export const EMPTY_REVIEW_COMMENT_SELECTION: ReviewCommentSelection = {
  scope: null,
  target: null,
  pending: null,
};

export const reviewCommentSelectionAtom = Atom.make(EMPTY_REVIEW_COMMENT_SELECTION).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:review-comment-selection"),
);

/** A pending comment as the diff draws it under its lines. */
export function inlineReviewComment({ record }: PendingReviewComment): ReviewInlineComment {
  return {
    id: record.contextId,
    sectionId: record.sectionId,
    sectionTitle: record.sectionTitle,
    filePath: record.filePath,
    startIndex: record.startIndex,
    endIndex: record.endIndex,
    ...(record.blockOffset !== undefined ? { blockOffset: record.blockOffset } : {}),
    ...(record.baseFileId !== undefined ? { baseFileId: record.baseFileId } : {}),
    rangeLabel: record.rangeLabel,
    text: record.text,
    diff: record.diff,
  };
}
