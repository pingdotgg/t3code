import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";

import {
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";

/** The folder a thread works in, its worktree or its project's, and the project's name. */
export function useThreadWorkspace(threadRef: ScopedThreadRef) {
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const projectId = shell?.projectId ?? thread?.projection.thread.projectId ?? null;
  const project = useAtomValue(projectAtomOrNone(threadRef.environmentId, projectId));
  return {
    thread,
    cwd: worktreePath ?? project?.workspaceRoot ?? null,
    projectName: project?.title ?? "Files",
  };
}
