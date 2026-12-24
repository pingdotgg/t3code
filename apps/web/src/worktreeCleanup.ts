import { isSameOrInsideProjectPath } from "@t3tools/shared/path";

import type { Project, ThreadShell } from "./types";

export function getOrphanedWorktreePathForThread(
  threads: ReadonlyArray<Pick<ThreadShell, "id" | "worktreePath">>,
  threadId: ThreadShell["id"],
  projects: ReadonlyArray<Pick<Project, "workspaceRoot">> = [],
): string | null {
  const targetThread = threads.find((thread) => thread.id === threadId);
  if (!targetThread) {
    return null;
  }

  const targetWorktreePath = targetThread.worktreePath?.trim();
  if (!targetWorktreePath) {
    return null;
  }

  // Confirming deletion force-removes the folder, including any project or
  // other thread's checkout inside it.
  const isShared =
    threads.some(
      (thread) =>
        thread.id !== threadId &&
        thread.worktreePath !== null &&
        isSameOrInsideProjectPath(targetWorktreePath, thread.worktreePath),
    ) ||
    projects.some((project) =>
      isSameOrInsideProjectPath(targetWorktreePath, project.workspaceRoot),
    );

  return isShared ? null : targetWorktreePath;
}

export function formatWorktreePathForDisplay(worktreePath: string): string {
  const trimmed = worktreePath.trim();
  if (!trimmed) {
    return worktreePath;
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  const lastPart = parts[parts.length - 1]?.trim() ?? "";
  return lastPart.length > 0 ? lastPart : trimmed;
}

const WORKTREE_CHANGES_LISTED = 5;

export interface WorktreeLocalChanges {
  /** Changed files, untracked included; null when the read failed and nothing is known. */
  readonly count: number | null;
  readonly listed: ReadonlyArray<string>;
}

/**
 * What a forced removal would discard, from the worktree's own status. A failed or
 * non-repository read is reported as unknown so the dialog never claims "no changes".
 */
export function summarizeWorktreeLocalChanges(
  status: {
    readonly isRepo: boolean;
    readonly hasWorkingTreeChanges: boolean;
    readonly workingTree: {
      readonly files: ReadonlyArray<{ readonly path: string }>;
      readonly fileCount?: number | undefined;
    };
  } | null,
): WorktreeLocalChanges | null {
  if (status === null || !status.isRepo) return { count: null, listed: [] };
  if (!status.hasWorkingTreeChanges) return null;
  const files = status.workingTree.files;
  return {
    count: Math.max(status.workingTree.fileCount ?? files.length, files.length, 1),
    listed: files.slice(0, WORKTREE_CHANGES_LISTED).map((file) => file.path),
  };
}
