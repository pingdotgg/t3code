import {
  pullRequestConversationThreads,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestConversationThread,
} from "@t3tools/contracts/pullRequest";
import { pullRequestCommentKey } from "@t3tools/client-runtime/state/pull-requests";
import { orderByTime } from "@t3tools/client-runtime/time-order";

export type ActivityEvent =
  | { readonly kind: "comment"; readonly key: string; readonly comment: PullRequestComment }
  | {
      readonly kind: "discussion";
      readonly key: string;
      readonly thread: PullRequestConversationThread;
    }
  | { readonly kind: "commit"; readonly key: string; readonly commit: PullRequestCommit };

function eventDate(event: ActivityEvent) {
  return event.kind === "comment"
    ? event.comment.createdAt
    : event.kind === "discussion"
      ? (event.thread.comments[0]?.createdAt ?? "")
      : event.commit.committedDate;
}

/**
 * apps/mobile's pullRequestTimelineRows without the views: conversation comments, one entry per
 * review discussion, and each commit, in date order.
 */
export function pullRequestActivityEvents(
  activity: PullRequestActivity,
  newestFirst: boolean,
): ReadonlyArray<ActivityEvent> {
  const threads = pullRequestConversationThreads(activity);
  const discussionIds = new Set(
    threads.flatMap((thread) => thread.comments.map((comment) => comment.id)),
  );
  const events: ActivityEvent[] = [
    ...activity.comments
      .filter((comment) => !discussionIds.has(comment.id))
      .map((comment) => ({
        kind: "comment" as const,
        key: `comment:${pullRequestCommentKey(comment.id)}`,
        comment,
      })),
    ...threads.map((thread) => ({
      kind: "discussion" as const,
      key: `discussion:${thread.id}`,
      thread,
    })),
    ...activity.commits.map((commit) => ({
      kind: "commit" as const,
      key: `commit:${commit.oid}`,
      commit,
    })),
  ];
  return orderByTime(events, eventDate, newestFirst);
}
