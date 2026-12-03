import {
  worktreeRepositoryChoices,
  type WorktreeRepositoryChoice,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { useState } from "react";

import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";

interface WorktreeRepositoryChoices {
  /** The project's tracked Git folders. Null while they load or when they cannot be read. */
  readonly choices: ReadonlyArray<WorktreeRepositoryChoice> | null;
  /** Whether a worktree thread has a repository to work in besides the project folder. */
  readonly tracksGitRepositories: boolean;
  /** Reads the folders again; a repository gets its first commit outside the app. */
  readonly refresh: () => void;
}

const NO_TRACKED_FOLDERS: WorktreeRepositoryChoices = Object.freeze({
  choices: Object.freeze([]),
  tracksGitRepositories: false,
  refresh: () => {},
});

/**
 * The tracked Git folders a new worktree thread of this project can take. A project that tracks
 * no folders asks the server nothing.
 */
export function useWorktreeRepositoryChoices(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "trackedFolders"
  > | null,
  /** The base the worktree would start from; a repository with no commit yet may have it. */
  baseBranch?: string | null,
): WorktreeRepositoryChoices {
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  const folders = useEnvironmentQuery(
    project !== null && tracksFolders
      ? filesystemEnvironment.listFolders({
          environmentId: project.environmentId,
          input: { projectId: project.id, ...(baseBranch ? { baseBranch } : {}) },
        })
      : null,
  );
  // A new base lists the folders again; the last listing stands in until it arrives.
  const [listed, setListed] = useState(() => ({ projectId: project?.id, data: folders.data }));
  if (folders.data !== null && folders.data !== listed.data) {
    setListed({ projectId: project?.id, data: folders.data });
  }
  const data =
    folders.data ?? (folders.isPending && listed.projectId === project?.id ? listed.data : null);
  if (project === null || !tracksFolders) return NO_TRACKED_FOLDERS;
  if (data === null) {
    // Unknown, whether loading or unreadable: the server decides, so a worktree send it cannot
    // serve fails there and never runs in the original checkouts.
    return { choices: null, tracksGitRepositories: true, refresh: folders.refresh };
  }
  const choices = worktreeRepositoryChoices({
    folders: data.folders,
    projectRoot: project.workspaceRoot,
  });
  return {
    choices,
    // A repository with no commit yet is no choice, but the worktree is still the server's to plan.
    tracksGitRepositories: data.folders.some((folder) => folder.state === "git"),
    refresh: folders.refresh,
  };
}
