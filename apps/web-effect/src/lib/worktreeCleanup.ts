import type { ThreadId } from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";

/** apps/web's worktreeCleanup: the thread's worktree when no other thread uses it. */
export function getOrphanedWorktreePathForThread(
  threads: ReadonlyArray<{ readonly id: ThreadId; readonly worktreePath?: string | null }>,
  threadId: ThreadId,
): string | null {
  const targetWorktreePath = threads.find((thread) => thread.id === threadId)?.worktreePath?.trim();
  if (!targetWorktreePath) return null;

  // Threads can store one worktree as `/repo/wt` and `/repo/wt/`, and
  // confirming deletion force-removes the checkout for every thread on it.
  const targetKey = normalizeProjectPathForComparison(targetWorktreePath);
  const isShared = threads.some(
    (thread) =>
      thread.id !== threadId &&
      thread.worktreePath != null &&
      normalizeProjectPathForComparison(thread.worktreePath) === targetKey,
  );
  return isShared ? null : targetWorktreePath;
}

/** The worktree's folder name, as apps/web shows it. */
export function formatWorktreePathForDisplay(worktreePath: string): string {
  const trimmed = worktreePath.trim();
  if (!trimmed) return worktreePath;
  const lastPart = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").split("/").at(-1)?.trim() ?? "";
  return lastPart.length > 0 ? lastPart : trimmed;
}
