import type { ThreadId, WorktreeSetupSnapshot } from "@t3tools/contracts";
import {
  holdWorktreeSetupSnapshot,
  worktreeSetupSettledTurn,
  type HeldWorktreeSetup,
} from "@t3tools/client-runtime/worktree-setup";
import type { ThreadFeedRow } from "./pending-thread-feed";

/** A subscription can close or replay an older value during the setup handoff. */
export function resolveWorktreeSetupSnapshot(
  threadId: ThreadId | null,
  latest: WorktreeSetupSnapshot | null | undefined,
  held: HeldWorktreeSetup | null,
): HeldWorktreeSetup | null {
  const previous = held?.snapshot.threadId === threadId ? held : null;
  if (latest === undefined || (latest !== null && latest.threadId !== threadId)) return previous;
  return holdWorktreeSetupSnapshot(previous, latest);
}

/**
 * The feed row the setup card renders below: the first prompt, or, as on web, the end of the
 * follow-up turn a handed-off setup settled in. -1 when the feed has no prompt yet.
 */
export function resolveWorktreeSetupAnchorIndex(
  feed: ReadonlyArray<ThreadFeedRow>,
  handedOffSnapshot: WorktreeSetupSnapshot | null,
): number {
  const userEntries = feed.flatMap((entry, index) =>
    entry.type === "message" && entry.message.role === "user"
      ? [{ index, sentAt: entry.message.createdAt }]
      : [],
  );
  const lateTurn = handedOffSnapshot
    ? worktreeSetupSettledTurn(
        handedOffSnapshot,
        userEntries.map((entry) => entry.sentAt),
      )
    : -1;
  return lateTurn > 0
    ? (userEntries[lateTurn + 1]?.index ?? feed.length) - 1
    : (userEntries[0]?.index ?? -1);
}
