import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { mayWorkInSubfolder } from "@t3tools/client-runtime/thread-working-directory";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { useProject } from "~/state/entities";
import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";

type DraftWorktree = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
};

/** Null for a draft that starts in its project's folder or can only work at its worktree's root. */
export const draftTaskFolderAtom = (
  draft: DraftWorktree | null,
  project: EnvironmentProject | null,
) =>
  draft === null || draft.worktreePath === null || !mayWorkInSubfolder(project)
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
  const project = useProject(draft && scopeProjectRef(draft.environmentId, draft.projectId));
  return useEnvironmentQuery(draftTaskFolderAtom(draft, project)).data?.workingDirectory;
}
