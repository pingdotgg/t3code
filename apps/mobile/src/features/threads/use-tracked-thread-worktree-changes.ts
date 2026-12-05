import { useAtomValue } from "@effect/atom-react";
import { threadGitRepositories } from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { filesystemEnvironment } from "../../state/filesystem";
import { vcsEnvironment } from "../../state/vcs";
import { findDirtyTrackedThreadWorktree } from "./thread-changes-summary";

const NO_TRACKED_WORKTREE = Atom.make(null);

export function useTrackedThreadWorktreeChanges(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadCwd: string | null;
  readonly worktreePath: string | null;
  readonly repositoryRoot: string | undefined;
}) {
  const { environmentId, projectId, threadCwd, worktreePath, repositoryRoot } = input;
  const changes = useMemo(() => {
    if (environmentId === null || projectId === null || threadCwd === null) {
      return NO_TRACKED_WORKTREE;
    }
    return Atom.make((get) => {
      // A task works in its own repository worktrees. Only in-place threads read the project folders.
      const taskFolder =
        worktreePath === null
          ? null
          : get(filesystemEnvironment.taskFolder({ environmentId, input: { worktreePath } }));
      const projectFolders =
        worktreePath !== null
          ? null
          : get(filesystemEnvironment.listFolders({ environmentId, input: { projectId } }));
      if (taskFolder?._tag === "Initial" || projectFolders?._tag === "Initial") return "pending";
      const repositories = threadGitRepositories({
        changed: [],
        taskFolder:
          taskFolder && AsyncResult.isSuccess(taskFolder) ? taskFolder.value.taskFolder : null,
        folders:
          projectFolders && AsyncResult.isSuccess(projectFolders)
            ? projectFolders.value.folders
            : null,
        threadCwd,
      });
      return findDirtyTrackedThreadWorktree(repositories, threadCwd, repositoryRoot, (cwd) => {
        const status = get(
          vcsEnvironment.status({ environmentId, input: { cwd, includeRemote: false } }),
        );
        if (AsyncResult.isSuccess(status)) return status.value;
        return status._tag === "Initial" ? "pending" : null;
      });
    });
  }, [environmentId, projectId, threadCwd, worktreePath, repositoryRoot]);
  return useAtomValue(changes);
}
