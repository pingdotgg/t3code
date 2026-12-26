import type {
  VcsCleanupWorktreeInput,
  VcsListWorktreesInput,
  VcsWorktreeEntry,
} from "@t3tools/contracts/git";
import { msg } from "gt-i18n";
import type { EnvironmentProject } from "./state/models.ts";

export function worktreeRepositories(projects: readonly EnvironmentProject[]) {
  return projects.flatMap((project) => {
    if (project.isScratch) return [];
    return [
      { project, name: project.title, cwd: project.workspaceRoot },
      ...(project.trackedFolders ?? [])
        .filter((folder) => folder.path !== project.workspaceRoot)
        .map((folder) => ({
          project,
          name: `${project.title} / ${folder.name}`,
          cwd: folder.path,
        })),
    ];
  });
}

export function filterWorktrees(
  entries: readonly VcsWorktreeEntry[],
  query: string,
  mergedOnly: boolean,
) {
  const text = query.trim().toLowerCase();
  return entries.filter(
    (entry) =>
      (!mergedOnly || entry.merged === true) &&
      (!text ||
        [entry.path, entry.branch, entry.upstream, entry.head].some((s) =>
          s?.toLowerCase().includes(text),
        )),
  );
}

export function worktreeCleanupInput(
  input: VcsListWorktreesInput,
  entry: VcsWorktreeEntry,
): VcsCleanupWorktreeInput | null {
  if (entry.blockedReason || !entry.head || !entry.branch) return null;
  return {
    ...input,
    path: entry.path,
    expectedHead: entry.head,
    expectedBranch: entry.branch,
    ...(entry.merged === true ? {} : { allowUnmerged: true }),
  };
}

const blockedMessages = {
  main: msg("Main checkout"),
  project: msg("Used by a project"),
  locked: msg("Locked by Git"),
  missing: msg("Checkout missing"),
  dirty: msg("Uncommitted changes"),
  detached: msg("Detached HEAD"),
  active: msg("Used by a thread"),
  unknown: msg("Could not verify checkout"),
  taskFolder: msg("Part of a task folder"),
};

export function worktreeBlockedMessage(reason: NonNullable<VcsWorktreeEntry["blockedReason"]>) {
  return blockedMessages[reason];
}

export function worktreeCleanupMessage(entry: VcsWorktreeEntry, baseBranch: string | null) {
  const path = entry.path;
  const branch = entry.branch ?? "";
  return entry.merged === true && baseBranch
    ? msg`Remove ${{ path }} and its ignored files? The branch ${{ branch }} is merged into ${{ baseBranch }}. The branch, its history and chats will be kept.`
    : msg`The branch ${{ branch }} may have unmerged commits. Remove ${{ path }} and its ignored files? The branch, its history and chats will be kept.`;
}
