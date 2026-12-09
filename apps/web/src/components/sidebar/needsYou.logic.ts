import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";

import type { SidebarThreadSummary } from "../../types";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";

export type NeedsYouFilter = "all" | "blocked" | "waiting" | "done";

type Bucket = Exclude<NeedsYouFilter, "all">;

function bucketOf(thread: SidebarThreadSummary): Bucket | null {
  const status = resolveThreadListRowStatus(thread);
  switch (status) {
    case "failed":
    case "limited":
      return "blocked";
    case "input":
    case "approval":
    case "request":
      return "waiting";
    case "ready":
      return hasUnseenCompletion(thread) ? "done" : null;
    default:
      return null;
  }
}

/**
 * Whether a row needs the user (blocked, waiting on them, or done and unseen), judged with the
 * sidebar's local visit watermark as the row itself is.
 */
export function isNeedsYouThread(
  thread: SidebarThreadSummary,
  localLastVisitedAt: string | undefined,
): boolean {
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  return bucketOf(lastVisitedAt === undefined ? thread : { ...thread, lastVisitedAt }) !== null;
}

/** The thread a request rolls up to: a subagent's parent, or the thread a task was delegated from. */
export function requestParentKeyOf(thread: SidebarThreadSummary): string | null {
  const { parentThreadId, relationshipToParent } = thread.lineage;
  if (relationshipToParent === "subagent" && parentThreadId !== null) {
    return `${thread.environmentId}:${parentThreadId}`;
  }
  const { delegatedFrom } = thread;
  return delegatedFrom ? `${delegatedFrom.environmentId}:${delegatedFrom.threadId}` : null;
}

function keyOf(thread: SidebarThreadSummary): string {
  return `${thread.environmentId}:${thread.id}`;
}

/**
 * Counts what needs the user. A waiting subagent or delegated task under a waiting parent is the
 * same request, so a waiting chain counts once, at the top of the chain.
 */
export function countNeedsYou(
  threads: ReadonlyArray<SidebarThreadSummary>,
): Record<NeedsYouFilter, number> {
  const bucketByKey = new Map(threads.map((thread) => [keyOf(thread), bucketOf(thread)]));
  const counts: Record<NeedsYouFilter, number> = { all: 0, blocked: 0, waiting: 0, done: 0 };
  for (const thread of threads) {
    const bucket = bucketOf(thread);
    if (bucket === null) continue;
    const parentKey = requestParentKeyOf(thread);
    if (bucket === "waiting" && parentKey !== null && bucketByKey.get(parentKey) === "waiting") {
      continue;
    }
    counts[bucket] += 1;
    counts.all += 1;
  }
  return counts;
}

/** Every thread in the filter, subagents included, so a filtered list can show them. */
export function filterNeedsYou(
  threads: ReadonlyArray<SidebarThreadSummary>,
  filter: NeedsYouFilter,
): ReadonlyArray<SidebarThreadSummary> {
  return threads.filter((thread) => {
    const bucket = bucketOf(thread);
    return bucket !== null && (filter === "all" || bucket === filter);
  });
}
