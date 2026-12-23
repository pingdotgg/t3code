import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { readProject } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { reportProjectFailure } from "./useProjectGroupUpdate";

/**
 * Moves a thread to a project, or to No project for `null`, and reports the result in a toast.
 * `title` names a project this client has not synced yet.
 */
export function useMoveThreadToProject() {
  const gt = useGT();
  const m = useMessages();
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });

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
