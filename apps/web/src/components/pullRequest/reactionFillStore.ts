import type { PullRequestReaction, PullRequestThreadCommentsResult } from "@t3tools/contracts";

// Hot pull request reads leave review comment reactions out of the document, and the client
// re-reads each thread's first page — the query that still carries them — once the thread shows.
// The reads are module-level so a remount or a second surface never starts one again, and every
// surface reading the same detail shares one fill.
const reactionsByComment = new Map<string, ReadonlyArray<PullRequestReaction>>();
const threadByComment = new Map<string, string>();
const filledThreads = new Set<string>();
const inFlight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let version = 0;

export function subscribeReactionFills(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function reactionFillVersion(): number {
  return version;
}

function publish() {
  version += 1;
  for (const listener of listeners) listener();
}

/**
 * Starts the thread's first-page read unless it already ran or is running. Failures are not
 * cached, so the next render pass may try again; success is keyed by comment, since comment ids
 * are unique across threads.
 */
export function ensureThreadReactionsFilled(
  threadId: string,
  load: () => Promise<PullRequestThreadCommentsResult | null>,
): void {
  if (filledThreads.has(threadId) || inFlight.has(threadId)) return;
  const request = load()
    .then((page) => {
      // Released before the publish so a listener re-entering the pass does not see the thread
      // as still running.
      inFlight.delete(threadId);
      if (page === null) return;
      for (const comment of page.comments) {
        if (comment.reactions !== undefined) reactionsByComment.set(comment.id, comment.reactions);
        threadByComment.set(comment.id, threadId);
      }
      filledThreads.add(threadId);
      // Unbounded growth across pull requests only costs the threads their one re-read.
      if (filledThreads.size >= 500) {
        filledThreads.clear();
        reactionsByComment.clear();
        threadByComment.clear();
      }
      publish();
    })
    .catch(() => {
      inFlight.delete(threadId);
    });
  inFlight.set(threadId, request);
}

/**
 * The fill's answer for one comment, or undefined when the fill has not landed. An empty array is
 * a real answer: the thread was read and the comment has no reactions.
 */
export function filledCommentReactions(
  commentId: string,
): ReadonlyArray<PullRequestReaction> | undefined {
  return reactionsByComment.get(commentId);
}

/**
 * Drops the fill for the comment's thread after the viewer reacts to it, so the next render pass
 * re-reads the thread once instead of showing the pre-mutation answer.
 */
export function invalidateReactionFillForComment(commentId: string): void {
  const threadId = threadByComment.get(commentId);
  reactionsByComment.delete(commentId);
  if (threadId === undefined) return;
  filledThreads.delete(threadId);
  publish();
}

/**
 * Comments with the fill's reactions overlaid wherever the hot read left them out. Returns the
 * input unchanged when no fill applies, so render caches keyed on identity survive.
 */
export function overlayFilledReactions<
  T extends { readonly id: string; readonly reactions?: unknown },
>(comments: ReadonlyArray<T>): ReadonlyArray<T> {
  if (reactionsByComment.size === 0) return comments;
  let overlaid: Array<T> | null = null;
  for (const [index, comment] of comments.entries()) {
    const reactions = reactionsByComment.get(comment.id);
    if (reactions === undefined || reactions === comment.reactions) continue;
    if (overlaid === null) overlaid = comments.slice();
    overlaid[index] = { ...comment, reactions };
  }
  return overlaid ?? comments;
}
