import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";

/** apps/web's worktreeCleanup: the thread's worktree when no other thread or project uses it. */
export function getOrphanedWorktreePathForThread(
  threads: ReadonlyArray<{ readonly id: ThreadId; readonly worktreePath?: string | null }>,
  threadId: ThreadId,
  projects: ReadonlyArray<{ readonly workspaceRoot: string }> = [],
): string | null {
  const targetWorktreePath = threads.find((thread) => thread.id === threadId)?.worktreePath?.trim();
  if (!targetWorktreePath) return null;

  // Confirming deletion force-removes the folder, including any project or
  // other thread's checkout inside it.
  const isShared =
    threads.some(
      (thread) =>
        thread.id !== threadId &&
        thread.worktreePath != null &&
        isSameOrInsideProjectPath(targetWorktreePath, thread.worktreePath),
    ) ||
    projects.some((project) =>
      isSameOrInsideProjectPath(targetWorktreePath, project.workspaceRoot),
    );
  return isShared ? null : targetWorktreePath;
}

/**
 * The threads deleting `threadId` removes, with `deleted` (already gone in the same batch): as the
 * server's delete cascade, side chats and subagents go with their parent, all the way down.
 */
export function threadDeletionCascade(
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly lineage: {
      readonly parentThreadId: ThreadId | null;
      readonly sideChat?: boolean | undefined;
      readonly relationshipToParent: "fork" | "subagent" | null;
    };
  }>,
  threadId: ThreadId,
  deleted: ReadonlyArray<ThreadId>,
): Set<ThreadId> {
  const removed = new Set<ThreadId>(deleted);
  const visited = new Set<ThreadId>([threadId, ...removed]);
  for (const parentId of visited) {
    for (const { id, lineage } of threads) {
      if (lineage.parentThreadId !== parentId) continue;
      if (lineage.sideChat === true || lineage.relationshipToParent === "subagent") {
        visited.add(id);
        removed.add(id);
      }
    }
  }
  return removed;
}

/** The worktree's folder name, as apps/web shows it. */
export function formatWorktreePathForDisplay(worktreePath: string): string {
  const trimmed = worktreePath.trim();
  if (!trimmed) return worktreePath;
  const lastPart = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").split("/").at(-1)?.trim() ?? "";
  return lastPart.length > 0 ? lastPart : trimmed;
}
