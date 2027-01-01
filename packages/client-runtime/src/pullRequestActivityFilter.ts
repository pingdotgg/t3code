import {
  pullRequestConversationThreads,
  type PullRequestActivity,
  type PullRequestActor,
  type PullRequestComment,
  type PullRequestConversationThread,
} from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

export interface ActivityFilter {
  readonly kind: "all" | "comments" | "unresolved" | "commits";
  readonly bots: boolean;
  readonly resolved: boolean;
  readonly newestFirst: boolean;
}

export const DEFAULT_ACTIVITY_FILTER: ActivityFilter = {
  kind: "all",
  bots: false,
  resolved: false,
  newestFirst: true,
};

function isBot(actor: PullRequestActor | null) {
  return actor?.isBot === true;
}

// GitLab records withdrawal as a separate event. Hiding it leaves the earlier approval visible.
export function isGitLabApprovalWithdrawal(
  comment: PullRequestComment,
  provider: SourceControlProviderKind | undefined,
) {
  return provider === "gitlab" && comment.kind === "review" && comment.reviewState === "DISMISSED";
}

export function matchesPullRequestCommentFilter(
  comment: PullRequestComment,
  filter: Pick<ActivityFilter, "bots" | "resolved">,
  provider: SourceControlProviderKind | undefined,
) {
  if (isGitLabApprovalWithdrawal(comment, provider)) return true;
  const state = comment.reviewState?.trim().toUpperCase().replaceAll("-", "_");
  if (!filter.resolved && state === "DISMISSED") return false;
  return (
    filter.bots || !isBot(comment.author) || state === "APPROVED" || state === "CHANGES_REQUESTED"
  );
}

export function pullRequestActivityVisibility({
  kind,
  resolved,
}: Pick<ActivityFilter, "kind" | "resolved">) {
  return {
    comments: kind === "all" || kind === "comments",
    commits: kind === "all" || kind === "commits",
    resolved: kind !== "unresolved" && resolved,
  };
}

export function filterPullRequestActivity(
  activity: PullRequestActivity,
  filter: ActivityFilter,
  provider?: SourceControlProviderKind,
) {
  const visible = pullRequestActivityVisibility(filter);
  const shown = (thread: PullRequestConversationThread) =>
    filter.kind !== "commits" &&
    (visible.resolved || !thread.isResolved) &&
    (filter.bots ||
      (thread.commentCount ?? 0) > thread.comments.length ||
      thread.nextCommentsCursor != null ||
      thread.comments.some((comment) => !isBot(comment.author)));
  const reviewThreads = activity.reviewThreads.filter(shown);
  const overviewThreads = activity.overviewThreads?.filter(shown);
  const allDiscussionIds = new Set(
    pullRequestConversationThreads(activity).flatMap((thread) =>
      thread.comments.map((comment) => comment.id),
    ),
  );
  const comments = !visible.comments
    ? []
    : activity.comments.filter(
        (comment) =>
          !allDiscussionIds.has(comment.id) &&
          matchesPullRequestCommentFilter(comment, filter, provider),
      );
  const filtered = {
    ...activity,
    comments,
    reviewThreads,
    ...(overviewThreads === undefined ? {} : { overviewThreads }),
    commits: visible.commits ? activity.commits : [],
    commentsTruncated: filter.kind !== "commits" && activity.commentsTruncated,
    reviewThreadsTruncated: filter.kind !== "commits" && activity.reviewThreadsTruncated,
  };
  const hiddenCount =
    activity.comments.filter((comment) => !allDiscussionIds.has(comment.id)).length -
    comments.length +
    (activity.reviewThreads.length - reviewThreads.length) +
    ((activity.overviewThreads?.length ?? 0) - (overviewThreads?.length ?? 0)) +
    (activity.commits.length - filtered.commits.length);
  return { activity: filtered, hiddenCount };
}
