import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";

/**
 * Where a draft that starts in an existing worktree will work. Its thread does not exist yet to
 * say so, so the server is asked. Undefined at the worktree's root, and from an older server.
 */
export function useDraftWorkingDirectory(
  draft: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  } | null,
): string | undefined {
  const worktreePath = draft?.worktreePath ?? null;
  return useEnvironmentQuery(
    draft !== null && worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: draft.environmentId,
          input: { worktreePath, projectId: draft.projectId },
        })
      : null,
  ).data?.workingDirectory;
}
