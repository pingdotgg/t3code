import {
  pullRequestConversationThreads,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestConversationThread,
} from "@t3tools/contracts";
import { orderByTime } from "@t3tools/client-runtime/time-order";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import { forgeMarkdownWithHtml, stripHtmlComments } from "../markdown/markdownHtml.ts";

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
      .map((comment) => ({ kind: "comment" as const, key: `comment:${comment.id}`, comment })),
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

const COLLAPSED_LENGTH = 1200;
const PRESERVE_RAW_HTML_MEDIA = /<(?:table|video)\b/i;

function hasMoreLines(text: string, limit: number): boolean {
  let count = 0;
  let idx = -1;
  while ((idx = text.indexOf("\n", idx + 1)) !== -1) {
    count += 1;
    if (count > limit) return true;
  }
  return false;
}

function commentBodyForPreview(body: string): string {
  return PRESERVE_RAW_HTML_MEDIA.test(body) ? stripHtmlComments(body) : forgeMarkdownWithHtml(body);
}

export function isLongCommentBody(body: string): boolean {
  const prepared = commentBodyForPreview(body);
  return prepared.length > 450 || hasMoreLines(prepared, 8);
}

export function commentPreviewMarkdown(body: string): string {
  const prepared = commentBodyForPreview(body);
  const long = prepared.length > 450 || hasMoreLines(prepared, 8);
  if (!long) return prepared;
  let end = splitsSurrogatePair(prepared, COLLAPSED_LENGTH)
    ? COLLAPSED_LENGTH - 1
    : COLLAPSED_LENGTH;
  // Avoid slicing mid-HTML tag when raw media HTML was preserved.
  if (PRESERVE_RAW_HTML_MEDIA.test(prepared)) {
    const lastOpen = prepared.lastIndexOf("<", end);
    const lastClose = prepared.lastIndexOf(">", end);
    if (lastOpen > lastClose) {
      const nextClose = prepared.indexOf(">", end);
      if (nextClose >= 0 && nextClose - end <= 512) end = nextClose + 1;
      else end = lastOpen;
    }
  }
  return prepared.slice(0, end);
}
