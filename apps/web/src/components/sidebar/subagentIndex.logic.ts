import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey as shellThreadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

type ThreadShell = EnvironmentThreadShell;

/** The subagent tree's key for a thread: environment and thread id, as the sidebar rows use. */
export const sidebarSubagentKey = (thread: Pick<ThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * Indexes the subagent tree: each parent's children, and each unsettled child's parent. A
 * delegated task nests under the thread it came from when `delegatedUnderParent` (keyed by the
 * shell store's thread key, not the sidebar's scoped key) says that parent lists it.
 */
export function indexSidebarSubagents(
  threads: readonly ThreadShell[],
  delegatedUnderParent: ReadonlySet<string>,
) {
  const children = new Map<string, ThreadShell[]>();
  const parentByChild = new Map<string, string>();
  for (const thread of threads) {
    if (
      thread.archivedAt !== null ||
      thread.deletedAt != null ||
      thread.lineage.sideChat ||
      thread.lineage.workflowStep
    )
      continue;
    const threadKey = sidebarSubagentKey(thread);
    const parent =
      thread.delegatedFrom &&
      delegatedUnderParent.has(shellThreadKey(scopeThreadRef(thread.environmentId, thread.id)))
        ? thread.delegatedFrom
        : thread.lineage.relationshipToParent === "subagent" &&
            thread.lineage.parentThreadId !== null
          ? scopeThreadRef(thread.environmentId, thread.lineage.parentThreadId)
          : null;
    if (parent === null) continue;
    const key = scopedThreadKey(parent);
    if (threadKey === key) continue;
    if (thread.settledOverride !== "settled") parentByChild.set(threadKey, key);
    const siblings = children.get(key);
    if (siblings) siblings.push(thread);
    else children.set(key, [thread]);
  }
  for (const siblings of children.values()) {
    siblings.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  return { childrenByParent: children, parentByChild };
}
