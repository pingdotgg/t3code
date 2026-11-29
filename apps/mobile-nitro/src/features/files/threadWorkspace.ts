import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { environmentProjects, environmentThreadDetails } from "../../state/threads.ts";

/** The folder a thread works in, its worktree or its project's, and the project's name. */
export function useThreadWorkspace(threadRef: ScopedThreadRef) {
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const project = useAtomValue(
    environmentProjects.projectAtom({
      environmentId: threadRef.environmentId,
      projectId: thread?.projection.thread.projectId ?? ("" as never),
    }),
  );
  return {
    thread,
    cwd: worktreePath ?? project?.workspaceRoot ?? null,
    projectName: project?.title ?? "Files",
  };
}
