import type { PullRequestActivity, PullRequestListEntry } from "@t3tools/contracts";

/** What the user last saw of one of their own open requests. */
export interface AuthoredMergeRequestSnapshot {
  readonly updatedAt: string;
  readonly reviewDecision: string | null;
  readonly checksState: string | null;
  /** Comments from others up to here were already told. */
  readonly commentsSeenAt: string;
}

export function snapshotOf(
  entry: Pick<PullRequestListEntry, "updatedAt" | "reviewDecision" | "checksState">,
  commentsSeenAt: string,
): AuthoredMergeRequestSnapshot {
  return {
    updatedAt: entry.updatedAt,
    reviewDecision: entry.reviewDecision ?? null,
    checksState: entry.checksState ?? null,
    commentsSeenAt,
  };
}

/** News the list itself shows: a new review decision or a pipeline that started failing. */
export function listFeedback(
  previous: AuthoredMergeRequestSnapshot,
  entry: Pick<PullRequestListEntry, "reviewDecision" | "checksState">,
): ReadonlyArray<"approved" | "changes-requested" | "pipeline-failed"> {
  const news: Array<"approved" | "changes-requested" | "pipeline-failed"> = [];
  const decision = entry.reviewDecision ?? null;
  if (decision !== previous.reviewDecision) {
    if (decision === "approved") news.push("approved");
    if (decision === "changes-requested") news.push("changes-requested");
  }
  if (entry.checksState === "failing" && previous.checksState !== "failing") {
    news.push("pipeline-failed");
  }
  return news;
}

/** Comments and review notes by anyone but the viewer, newer than `since`. */
export function newCommentsFromOthers(
  activity: Pick<PullRequestActivity, "comments" | "reviewThreads">,
  viewerLogin: string | null,
  since: string,
): { readonly count: number; readonly authors: ReadonlyArray<string>; readonly latestAt: string } {
  const sinceMs = Date.parse(since);
  const isViewer = (login: string | undefined) =>
    viewerLogin !== null &&
    login !== undefined &&
    login.toLowerCase() === viewerLogin.toLowerCase();
  const comments = [
    ...activity.comments,
    ...activity.reviewThreads.flatMap((thread) => thread.comments),
  ].filter(
    (comment) =>
      !isViewer(comment.author?.login) &&
      comment.body.trim().length > 0 &&
      Date.parse(comment.createdAt) > sinceMs,
  );
  const authors = [
    ...new Set(comments.map((comment) => comment.author?.name || comment.author?.login || "?")),
  ];
  const latestAt = comments.reduce(
    (latest, comment) => (comment.createdAt > latest ? comment.createdAt : latest),
    since,
  );
  return { count: comments.length, authors, latestAt };
}
