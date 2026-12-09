import {
  getThreadSortTimestamp,
  resolveThreadActivityTimestamp,
  type ThreadSortInput,
} from "@t3tools/client-runtime/state/thread-sort";

import type { ThreadListOrder } from "./threadListLens";

type OrderableThread = ThreadSortInput &
  Parameters<typeof resolveThreadActivityTimestamp>[0] & {
    readonly id: string;
    readonly environmentId: string;
  };

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function timestampFor(thread: OrderableThread, order: Exclude<ThreadListOrder, "manual">): number {
  if (order === "created") return getThreadSortTimestamp(thread, "created_at");
  // Activity is the user's latest message or the latest run's request, start or finish,
  // as the Settled shelf dates a thread.
  const activity = resolveThreadActivityTimestamp(thread);
  const parsed = activity === null ? Number.NaN : Date.parse(activity);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * Threads newest first by creation or by latest activity; a thread with no valid time goes
 * last. Ties go by id, then environment, compared by code point so every client agrees.
 */
export function orderThreadsForList<T extends OrderableThread>(
  threads: ReadonlyArray<T>,
  order: Exclude<ThreadListOrder, "manual">,
): T[] {
  return threads
    .map((thread) => ({ thread, timestamp: timestampFor(thread, order) }))
    .sort(
      (left, right) =>
        (right.timestamp === left.timestamp ? 0 : right.timestamp > left.timestamp ? 1 : -1) ||
        compareCodePoints(left.thread.id, right.thread.id) ||
        compareCodePoints(left.thread.environmentId, right.thread.environmentId),
    )
    .map(({ thread }) => thread);
}

/**
 * The threads whose rows may be dragged. Order keys come from a row's neighbours, so a list a
 * filter thins out or an applied order rearranges allows no drag: it would write wrong keys.
 */
export function reorderableThreads<T>(
  visible: ReadonlyArray<T>,
  list: { readonly filtering: boolean; readonly order: ThreadListOrder },
): ReadonlyArray<T> {
  return list.filtering || list.order !== "manual" ? [] : visible;
}
