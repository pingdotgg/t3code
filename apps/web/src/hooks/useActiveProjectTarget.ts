import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useProject, useThreadWorkspace } from "~/state/entities";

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
  const draft = useComposerDraftStore((store) =>
    workspace || !target
      ? null
      : target.kind === "server"
        ? store.getDraftThreadByRef(target.threadRef)
        : store.getDraftSession(target.draftId),
  );
  const threadRef =
    workspace && serverRef
      ? serverRef
      : draft
        ? scopeThreadRef(draft.environmentId, draft.threadId)
        : null;
  const projectId = workspace?.projectId ?? draft?.projectId ?? null;
  const project = useProject(
    threadRef && projectId ? scopeProjectRef(threadRef.environmentId, projectId) : null,
  );
  const cwd = (workspace ?? draft)?.worktreePath ?? project?.workspaceRoot;

  if (!threadRef || !project || !cwd) return null;

  return {
    environmentId: project.environmentId,
    cwd,
    projectName: project.title,
    threadRef,
  };
}
