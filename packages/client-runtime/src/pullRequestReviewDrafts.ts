import type { PullRequestReviewCommentDraft } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { PullRequestReviewCommentDraft as CommentSchema } from "@t3tools/contracts";

export type PendingReviewComment = PullRequestReviewCommentDraft & {
  readonly id: string;
  readonly headSha: string;
  readonly code: string;
};
export type ReviewDraft = {
  readonly summary: string;
  readonly comment: string;
  readonly comments: readonly PendingReviewComment[];
};
export const EMPTY_REVIEW_DRAFT: ReviewDraft = { summary: "", comment: "", comments: [] };

/**
 * The detail read a line comment's editor checks its head against. The default read answers with
 * the server's held copy while the host is asked again, and keeps answering with it when that
 * fails, so only the strict read can say the head has not moved.
 */
export function reviewCommentDetailTarget<Target extends { readonly input: object }>(
  target: Target,
) {
  return { ...target, input: { ...target.input, allowStale: false } };
}

/** Whether a line comment can be saved to the draft review: its head has to be the one read. */
export function canSaveReviewComment(input: {
  readonly draftsReady: boolean;
  readonly body: string;
  readonly headSha: string;
  readonly detail: { readonly headSha?: string | undefined } | null;
  readonly detailPending: boolean;
  readonly detailError: string | null;
  readonly canInlineComment: boolean;
}): boolean {
  return (
    input.draftsReady &&
    input.body.trim() !== "" &&
    input.detail?.headSha === input.headSha &&
    !input.detailPending &&
    input.detailError === null &&
    input.canInlineComment
  );
}

export function reviewDraftReplacement(draft: ReviewDraft, headSha: string | null, id?: string) {
  if (!id || headSha === null) return {};
  return draft.comments.some((comment) => comment.id === id && comment.headSha !== headSha)
    ? { draftId: id }
    : { resetOnReload: { replacingDraftId: undefined } };
}

export function pullRequestReviewKey(params: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly host?: string | undefined;
  readonly repository: string;
  readonly number: number;
}) {
  return JSON.stringify([
    params.environmentId,
    params.projectId,
    params.host ?? "",
    params.repository,
    params.number,
  ]);
}
const ReviewDraftDocument = Schema.Struct({
  version: Schema.Literal(1),
  drafts: Schema.Record(
    Schema.String,
    Schema.Struct({
      summary: Schema.String,
      comment: Schema.String,
      comments: Schema.Array(
        Schema.Struct({
          ...CommentSchema.fields,
          id: Schema.String,
          headSha: Schema.String,
          code: Schema.String,
        }),
      ),
    }),
  ),
});
const decodeDocument = Schema.decodeUnknownSync(Schema.fromJsonString(ReviewDraftDocument));

/** A missing file starts empty; one that does not decode throws, so callers never save over it. */
export function decodeReviewDrafts(raw: string | undefined): Readonly<Record<string, ReviewDraft>> {
  return raw === undefined ? {} : decodeDocument(raw).drafts;
}
export function clearSubmittedReview(current: ReviewDraft, submitted: ReviewDraft): ReviewDraft {
  return {
    ...current,
    summary: current.summary === submitted.summary ? "" : current.summary,
    comments: current.comments.filter(
      (comment) =>
        !submitted.comments.some(
          (saved) =>
            saved.id === comment.id &&
            saved.body === comment.body &&
            saved.headSha === comment.headSha &&
            saved.path === comment.path &&
            saved.oldPath === comment.oldPath &&
            saved.code === comment.code &&
            samePosition(saved.position, comment.position),
        ),
    ),
  };
}

function samePosition(
  left: PendingReviewComment["position"],
  right: PendingReviewComment["position"],
) {
  if (left.kind === "added" && right.kind === "added") return left.newLine === right.newLine;
  if (left.kind === "deleted" && right.kind === "deleted") return left.oldLine === right.oldLine;
  return (
    left.kind === "context" &&
    right.kind === "context" &&
    left.oldLine === right.oldLine &&
    left.newLine === right.newLine &&
    left.side === right.side
  );
}
