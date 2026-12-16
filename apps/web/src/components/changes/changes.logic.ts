import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

export interface ChangesFolder {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly threads: ReadonlyArray<{ readonly id: ThreadId; readonly title: string }>;
}

/** Folders that live threads work in: a worktree, else the project's workspace root. */
export function groupThreadsByFolder(
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly title: string;
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
    readonly archivedAt: string | null;
    readonly deletedAt: string | null;
    readonly lineage: { readonly relationshipToParent?: string | null };
  }>,
  projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }>,
): ReadonlyArray<ChangesFolder> {
  const folders = new Map<
    string,
    { folder: Omit<ChangesFolder, "threads">; threads: ChangesFolder["threads"][number][] }
  >();
  for (const thread of threads) {
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.lineage.relationshipToParent === "subagent"
    ) {
      continue;
    }
    const cwd =
      thread.worktreePath ??
      projects.find(
        (project) =>
          project.id === thread.projectId && project.environmentId === thread.environmentId,
      )?.workspaceRoot;
    if (cwd === undefined) continue;
    const key = JSON.stringify([thread.environmentId, cwd]);
    const entry = folders.get(key) ?? {
      folder: { environmentId: thread.environmentId, cwd },
      threads: [],
    };
    entry.threads.push({ id: thread.id, title: thread.title });
    folders.set(key, entry);
  }
  return [...folders.values()]
    .map(({ folder, threads: folderThreads }) => ({ ...folder, threads: folderThreads }))
    .toSorted((a, b) => a.cwd.localeCompare(b.cwd));
}
