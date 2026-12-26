import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { mayWorkInSubfolder } from "@t3tools/client-runtime/thread-working-directory";

import type { ComposerDraftWorkspaceSelection } from "./use-composer-drafts";
import { filesystemEnvironment } from "./filesystem";
import { useEnvironmentQuery } from "./query";

/**
 * Where a draft that starts in an existing worktree will work. Its thread does not exist yet to
 * say so, so the server is asked. Undefined at the worktree's root, and from an older server.
 */
export function useDraftWorkingDirectory(
  project: EnvironmentProject | null,
  { mode, worktreePath }: Pick<ComposerDraftWorkspaceSelection, "mode" | "worktreePath">,
): string | undefined {
  return useEnvironmentQuery(
    project !== null && mode !== "worktree" && worktreePath !== null && mayWorkInSubfolder(project)
      ? filesystemEnvironment.taskFolder({
          environmentId: project.environmentId,
          input: { worktreePath, projectId: project.id },
        })
      : null,
  ).data?.workingDirectory;
}
