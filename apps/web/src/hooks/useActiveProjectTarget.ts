import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useProjects, useThreadWorkspace } from "~/state/entities";

import { useThreadRouteTarget } from "./useThreadRouteTarget";

export interface ActiveProjectTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly threadRef: ScopedThreadRef;
}

export function useActiveProjectTarget(): ActiveProjectTarget | null {
  const target = useThreadRouteTarget();
  const serverRef = target?.kind === "server" ? target.threadRef : null;
  const workspace = useThreadWorkspace(serverRef);
  const activeDraftThread = useComposerDraftStore((store) =>
    workspace || !target
      ? null
      : target.kind === "server"
        ? store.getDraftThreadByRef(target.threadRef)
        : store.getDraftSession(target.draftId),
  );
  const activeThread =
    workspace && serverRef ? { ...workspace, ...serverRef, id: serverRef.threadId } : null;
  const projects = useProjects();
  const thread = activeThread ?? activeDraftThread;
  const threadId = activeThread?.id ?? activeDraftThread?.threadId;
  const project = thread
    ? projects.find(
        (candidate) =>
          candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
      )
    : null;
  const cwd = thread?.worktreePath ?? project?.workspaceRoot;

  if (!thread || !threadId || !project || !cwd) return null;

  return {
    environmentId: project.environmentId,
    cwd,
    projectName: project.title,
    threadRef: scopeThreadRef(thread.environmentId, threadId),
  };
}
