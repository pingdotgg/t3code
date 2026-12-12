import type { PullRequestComment, PullRequestConversationThread } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { storedJson } from "../../lib/storage.ts";

/** apps/web's PullRequestConversationItem: a loose comment, or a review conversation. */
export type ConversationItem =
  | {
      readonly kind: "comment";
      readonly id: string;
      readonly createdAt: string;
      readonly comment: PullRequestComment;
    }
  | {
      readonly kind: "thread";
      readonly id: string;
      readonly createdAt: string;
      readonly root: PullRequestComment;
      readonly replies: ReadonlyArray<PullRequestComment>;
      readonly thread: PullRequestConversationThread;
    };

// Host UTC offsets make lexical timestamp sorting unsafe.
const instant = (iso: string) => Date.parse(iso);

/**
 * apps/web's pullRequestConversationItems: each conversation at its first comment's time, among
 * the loose comments in their own order.
 */
export function conversationItems(
  comments: ReadonlyArray<PullRequestComment>,
  threads: ReadonlyArray<PullRequestConversationThread>,
): ReadonlyArray<ConversationItem> {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const claimed = new Set<string>();
  const placed: Array<Extract<ConversationItem, { kind: "thread" }>> = [];
  for (const thread of threads) {
    const ordered = thread.comments
      .map(
        (comment): PullRequestComment =>
          byId.get(comment.id) ?? {
            ...comment,
            kind: "review-comment",
            path: thread.path,
            reviewState: null,
          },
      )
      .toSorted((left, right) => instant(left.createdAt) - instant(right.createdAt));
    const [root, ...replies] = ordered;
    if (root === undefined) continue;
    for (const comment of ordered) claimed.add(comment.id);
    placed.push({
      kind: "thread",
      id: thread.id,
      createdAt: root.createdAt,
      root,
      replies,
      thread,
    });
  }
  placed.sort((left, right) => instant(left.createdAt) - instant(right.createdAt));
  const items: Array<ConversationItem> = [];
  let next = 0;
  for (const comment of comments) {
    if (claimed.has(comment.id)) continue;
    while (next < placed.length && instant(placed[next]!.createdAt) < instant(comment.createdAt)) {
      items.push(placed[next++]!);
    }
    items.push({ kind: "comment", id: comment.id, createdAt: comment.createdAt, comment });
  }
  items.push(...placed.slice(next));
  return items;
}

const outcomeOf = (state: string | null) => state?.trim().toLowerCase().replaceAll("_", "-");

/**
 * apps/web's filterPullRequestConversationItems: an item stays while any of its comments passes,
 * so a finding stays beside a human reply to a bot, and a bot's verdict is never chatter.
 */
export function filterConversationItems(
  items: ReadonlyArray<ConversationItem>,
  filter: { readonly bots: boolean; readonly resolved: boolean },
): ReadonlyArray<ConversationItem> {
  return items.filter((item) =>
    (item.kind === "comment" ? [item.comment] : [item.root, ...item.replies]).some(
      (comment) =>
        (filter.bots ||
          comment.author?.isBot !== true ||
          outcomeOf(comment.reviewState) === "approved" ||
          outcomeOf(comment.reviewState) === "changes-requested") &&
        (filter.resolved ||
          !(
            (item.kind === "thread" && item.thread.isResolved) ||
            outcomeOf(comment.reviewState) === "dismissed"
          )),
    ),
  );
}

/** apps/web's comment filter, under its key: whether bot and resolved comments show. */
export const commentFilterStore = storedJson(
  "t3code:pull-request-comment-filter:v1",
  Schema.Struct({ bots: Schema.Boolean, resolved: Schema.Boolean }),
);
