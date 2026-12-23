import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { readProject } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { reportProjectFailure } from "./useProjectGroupUpdate";

/** The latest pending Add project for each draft or thread it will move, `null` for neither. */
export const latestProjectOpen = new Map<string | null, symbol>();

/** Moves a thread's workspace. Asking for a move drops an Add project still pending for the thread. */
export function useMoveThreadWorkspace() {
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  return (request: Parameters<typeof move>[0]) => {
    const { environmentId, input } = request;
    latestProjectOpen.delete(scopedThreadKey({ environmentId, threadId: input.threadId }));
    return move(request);
  };
}

/**
 * Moves a thread to a project, or to No project for `null`, and reports the result in a toast.
 * `title` names a project this client has not synced yet.
 */
export function useMoveThreadToProject() {
  const gt = useGT();
  const m = useMessages();
  const move = useMoveThreadWorkspace();

  return async (
    { environmentId, threadId }: ScopedThreadRef,
    projectId: ProjectId | null,
    title?: string,
  ) => {
    const result = await move({
      environmentId,
      input: {
        threadId,
        target: projectId === null ? { type: "scratch" } : { type: "project", projectId },
      },
    });
    if (result._tag === "Failure") {
      reportProjectFailure(gt`Could not change the workspace.`, result, m);
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Thread moved`,
      description:
        projectId === null
          ? gt`No project`
          : (readProject(scopeProjectRef(environmentId, projectId))?.title ?? title),
    });
  };
}
