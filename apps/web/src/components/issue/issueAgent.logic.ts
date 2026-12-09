import { threadIssueKeyOf, threadIssueKeysEqual, type ThreadIssueKey } from "@t3tools/contracts";

import type { SidebarThreadSummary } from "../../types";
import { filterNeedsYou } from "../sidebar/needsYou.logic";
import { isAtWork } from "../sidebar/todayStrip.logic";

/** What a work item's linked agent threads are doing, most pressing first. */
export type AgentBadge = "waiting" | "running" | "done";

/** The live threads linked to an item, most recently active first. Side chats are left out. */
export function linkedThreadsOf(
  threads: ReadonlyArray<SidebarThreadSummary>,
  item: ThreadIssueKey,
): ReadonlyArray<SidebarThreadSummary> {
  return threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.lineage.sideChat !== true &&
        (thread.issues ?? []).some((link) => threadIssueKeysEqual(link, item)),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/**
 * The badge for an item from its linked threads: waiting on the user (a question, an approval or
 * a failure) wins over an agent at work, which wins over a finished run.
 */
export function agentBadgeOf(linked: ReadonlyArray<SidebarThreadSummary>): AgentBadge | null {
  if (linked.length === 0) return null;
  if (
    filterNeedsYou(linked, "waiting").length > 0 ||
    filterNeedsYou(linked, "blocked").length > 0
  ) {
    return "waiting";
  }
  if (linked.some(isAtWork)) return "running";
  return linked.some((thread) => thread.latestRun?.status === "completed") ? "done" : null;
}

/** Every linked item's badge, read once for a whole board rather than per card. */
export function agentBadgeIndex(
  threads: ReadonlyArray<SidebarThreadSummary>,
): (item: ThreadIssueKey) => AgentBadge | null {
  const byItem = new Map<string, SidebarThreadSummary[]>();
  for (const thread of threads) {
    for (const link of thread.issues ?? []) {
      const key = threadIssueKeyOf(link);
      byItem.set(key, [...(byItem.get(key) ?? []), thread]);
    }
  }
  return (item) => {
    const linked = byItem.get(threadIssueKeyOf(item));
    return linked === undefined ? null : agentBadgeOf(linkedThreadsOf(linked, item));
  };
}
