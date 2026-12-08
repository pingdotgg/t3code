import {
  pullRequestConversationThreads,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestConversationThread,
} from "@t3tools/contracts";

export type ActivityEvent =
  | { readonly kind: "comment"; readonly key: string; readonly comment: PullRequestComment }
  | {
      readonly kind: "discussion";
      readonly key: string;
      readonly thread: PullRequestConversationThread;
    }
  | { readonly kind: "commit"; readonly key: string; readonly commit: PullRequestCommit };

function eventDate(event: ActivityEvent) {
  const date =
    event.kind === "comment"
      ? event.comment.createdAt
      : event.kind === "discussion"
        ? (event.thread.comments[0]?.createdAt ?? "")
        : event.commit.committedDate;
  const time = Date.parse(date);
  return Number.isFinite(time) ? time : 0;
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
      .map((comment) => ({ kind: "comment" as const, key: `comment:${comment.id}`, comment })),
    ...threads.map((thread) => ({
      kind: "discussion" as const,
      key: `discussion:${thread.id}`,
      thread,
    })),
    // Commits come oldest first and git keeps times to the second; reversing them keeps
    // same-second commits newest first through the stable sort below.
    ...(newestFirst ? [...activity.commits].reverse() : activity.commits).map((commit) => ({
      kind: "commit" as const,
      key: `commit:${commit.oid}`,
      commit,
    })),
  ];
  return events.sort((left, right) =>
    newestFirst ? eventDate(right) - eventDate(left) : eventDate(left) - eventDate(right),
  );
}
