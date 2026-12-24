import type { VcsStatusResult } from "@t3tools/contracts/git";

const LISTED_LIMIT = 5;

export interface WorktreeLocalChanges {
  /** Changed files, untracked included; null when the read failed and nothing is known. */
  readonly count: number | null;
  readonly listed: ReadonlyArray<string>;
}

/**
 * What a forced worktree removal would discard; null when nothing. A failed or non-repository
 * read is unknown, never clean, so a delete question cannot claim there is nothing to lose.
 */
export function summarizeWorktreeLocalChanges(
  status: Pick<VcsStatusResult, "isRepo" | "hasWorkingTreeChanges" | "workingTree"> | null,
): WorktreeLocalChanges | null {
  if (status === null || !status.isRepo) return { count: null, listed: [] };
  if (!status.hasWorkingTreeChanges) return null;
  const { files, fileCount } = status.workingTree;
  return {
    count: Math.max(fileCount ?? 0, files.length, 1),
    listed: files.slice(0, LISTED_LIMIT).map((file) => file.path),
  };
}
