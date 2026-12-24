import {
  worktreeRepositoryChoices,
  type WorktreeRepositoryChoice,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useEffect, useEffectEvent } from "react";

import { subscribeDocumentReturn } from "~/lib/documentActivity";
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

// A tab return fires both focus and visibilitychange; one read serves both.
const RETURN_DEBOUNCE_MS = 250;

const NO_TRACKED_FOLDERS: WorktreeRepositoryChoices = Object.freeze({
  choices: Object.freeze([]),
  tracksGitRepositories: false,
  refresh: () => {},
});

/**
 * The tracked Git folders a new worktree thread of this project can take. A project that tracks
 * no folders asks the server nothing. With `revalidateOnReturn`, the folders are read again when
 * the user returns while none offers a worktree yet, as one can gain its first commit outside the app.
 */
export function useWorktreeRepositoryChoices(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "trackedFolders"
  > | null,
  options?: { readonly revalidateOnReturn?: boolean },
): WorktreeRepositoryChoices {
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  const folders = useEnvironmentQuery(
    project !== null && tracksFolders
      ? filesystemEnvironment.listFolders({
          environmentId: project.environmentId,
          input: { projectId: project.id },
        })
      : null,
  );
  // Also while the first read is in flight: its answer may predate the repository.
  const awaitsChoice =
    project !== null &&
    tracksFolders &&
    options?.revalidateOnReturn === true &&
    (folders.data === null ||
      worktreeRepositoryChoices({
        folders: folders.data.folders,
        projectRoot: project.workspaceRoot,
      }).length === 0);
  const refreshFolders = useEffectEvent(folders.refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the window's return to re-read folders changed outside the app
  useEffect(() => {
    if (!awaitsChoice) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeDocumentReturn(() => {
      clearTimeout(timer);
      timer = setTimeout(refreshFolders, RETURN_DEBOUNCE_MS);
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [awaitsChoice]);
  if (project === null || !tracksFolders) return NO_TRACKED_FOLDERS;
  if (folders.data === null) {
    // Unknown, whether loading or unreadable: the server decides, so a worktree send it cannot
    // serve fails there and never runs in the original checkouts.
    return { choices: null, tracksGitRepositories: true, refresh: folders.refresh };
  }
  const choices = worktreeRepositoryChoices({
    folders: folders.data.folders,
    projectRoot: project.workspaceRoot,
  });
  return {
    choices,
    // A repository with no commit yet is no choice, but the worktree is still the server's to plan.
    tracksGitRepositories: folders.data.folders.some((folder) => folder.state === "git"),
    refresh: folders.refresh,
  };
}
