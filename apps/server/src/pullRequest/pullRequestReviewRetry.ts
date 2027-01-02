import {
  type PullRequestActivity,
  type PullRequestReviewCommentDraft,
  pullRequestConversationThreads,
} from "@t3tools/contracts/pullRequest";

/** How far the host's clock may trail this machine's. */
const CLOCK_SKEW_MS = 60_000;

/**
 * What is left to send of a review that failed after `since`, given what the host shows now. Only
 * an open comment by the viewer with the same text in the same place counts as sent, and each
 * counts once.
 */
export function unsentReviewParts<
  Review extends {
    readonly body: string;
    readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
  },
>(
  review: Review,
  activity: Pick<PullRequestActivity, "comments" | "reviewThreads" | "overviewThreads">,
  viewer: string,
  since: number,
): Review {
  const isSent = (
    posted: PullRequestActivity["reviewThreads"][number]["comments"][number] | undefined,
    body: string,
  ) =>
    posted !== undefined &&
    posted.author?.login.toLowerCase() === viewer.toLowerCase() &&
    Date.parse(posted.createdAt) >= since - CLOCK_SKEW_MS &&
    posted.body.trim() === body.trim();

  const open = activity.reviewThreads.filter((thread) => !thread.isResolved);
  const comments = review.comments.filter((comment) => {
    const { position } = comment;
    const index = open.findIndex((thread) => {
      const line =
        thread.side === "left"
          ? position.kind !== "added" && position.oldLine
          : position.kind !== "deleted" && position.newLine;
      return (
        thread.line === line &&
        // GitLab files a deleted line of a renamed file under its old name.
        (thread.path === comment.path || thread.path === comment.oldPath) &&
        isSent(thread.comments[0], comment.body)
      );
    });
    if (index === -1) return true;
    open.splice(index, 1);
    return false;
  });
  const summarySent = [
    ...activity.comments.filter((comment) => comment.path === null),
    ...pullRequestConversationThreads(activity).flatMap((thread) =>
      thread.path === null ? thread.comments.slice(0, 1) : [],
    ),
  ].some((posted) => isSent(posted, review.body));
  return { ...review, comments, body: summarySent ? "" : review.body };
}
