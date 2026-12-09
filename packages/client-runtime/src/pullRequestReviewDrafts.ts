import type { PullRequestReviewCommentDraft } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { PullRequestReviewCommentDraft as CommentSchema } from "@t3tools/contracts";

export type PendingReviewComment = PullRequestReviewCommentDraft & {
  readonly id: string;
  readonly headSha: string;
  readonly code: string;
};
type PullRequestParams = Parameters<typeof pullRequestReviewKey>[0];
export type ReviewDraftScope = PullRequestParams & { readonly viewer: string | null };
export type ReviewDraft = {
  readonly summary: string;
  readonly comment: string;
  readonly comments: readonly PendingReviewComment[];
};
export const EMPTY_REVIEW_DRAFT: ReviewDraft = { summary: "", comment: "", comments: [] };

export function reviewDraftReplacement(draft: ReviewDraft, headSha: string | null, id?: string) {
  if (!id || headSha === null) return {};
  return draft.comments.some((comment) => comment.id === id && comment.headSha !== headSha)
    ? { draftId: id }
    : { resetOnReload: { replacingDraftId: undefined } };
}

export function pullRequestReviewKey(
  params: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  },
  viewer?: string | null,
) {
  return JSON.stringify([
    ...(viewer === undefined ? [] : [viewer?.trim().toLowerCase() ?? null]),
    params.environmentId,
    params.projectId,
    params.host ?? "",
    params.repository,
    params.number,
  ]);
}
export const ReviewDraftDocument = Schema.Struct({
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
            samePosition(saved.position, comment.position) &&
            samePosition(saved.startPosition, comment.startPosition),
        ),
    ),
  };
}

function samePosition(
  left: PendingReviewComment["position"] | undefined,
  right: PendingReviewComment["position"] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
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
