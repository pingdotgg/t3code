import type * as DateTime from "effect/DateTime";

/** Fields that distinguish a user pin from a pin an older server copied onto a subagent. */
export interface PinnableThread {
  readonly lineage?:
    | {
        readonly relationshipToParent?: string | null | undefined;
        readonly sideChat?: boolean | undefined;
        readonly workflowStep?: boolean | undefined;
      }
    | null
    | undefined;
  readonly createdAt?: string | DateTime.Utc | undefined;
  readonly pinnedAt?: string | DateTime.Utc | null | undefined;
}

const epochMs = (at: string | DateTime.Utc | undefined) =>
  at === undefined ? Number.NaN : typeof at === "string" ? Date.parse(at) : at.epochMilliseconds;

// Older servers copied the parent's pin onto each new subagent, so such a pin is older than its thread.
const pinnedSinceCreation = (thread: PinnableThread) =>
  thread.pinnedAt != null && epochMs(thread.pinnedAt) >= epochMs(thread.createdAt);

/**
 * Whether the user pinned this child, giving it its own sidebar row. Side chats and workflow steps
 * have no view outside their parent's.
 */
export const isUserPinnedChild = (thread: PinnableThread): boolean =>
  thread.lineage?.sideChat !== true &&
  thread.lineage?.workflowStep !== true &&
  pinnedSinceCreation(thread);

/** Whether a thread counts as pinned in menus and shortcuts: a subagent's inherited pin does not. */
export const isThreadPinned = (thread: PinnableThread): boolean =>
  thread.lineage?.relationshipToParent === "subagent"
    ? pinnedSinceCreation(thread)
    : thread.pinnedAt != null;
