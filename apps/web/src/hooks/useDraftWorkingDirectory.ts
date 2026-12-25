import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";

type DraftWorktree = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
};

/** Null for a draft without an existing worktree, which starts in its project's folder. */
export const draftTaskFolderAtom = (draft: DraftWorktree | null) =>
  draft === null || draft.worktreePath === null
    ? null
    : filesystemEnvironment.taskFolder({
        environmentId: draft.environmentId,
        input: { worktreePath: draft.worktreePath, projectId: draft.projectId },
      });

/**
 * Where a draft that starts in an existing worktree will work. Its thread does not exist yet to
 * say so, so the server is asked. Undefined at the worktree's root, and from an older server.
 */
export function useDraftWorkingDirectory(draft: DraftWorktree | null): string | undefined {
  return useEnvironmentQuery(draftTaskFolderAtom(draft)).data?.workingDirectory;
}
