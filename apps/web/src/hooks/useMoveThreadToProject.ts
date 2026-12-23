import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readProject, readThreadShell } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

/** Moves a thread to a project, or to No project for `null`, and offers Undo in a toast. */
export function useMoveThreadToProject() {
  const gt = useGT();
  const m = useMessages();
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const reportFailure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const description = thrownErrorMessage(squashAtomCommandFailure(result), m);
    toastManager.add(stackedThreadToast({ type: "error", title, description }));
  };

  return async (thread: ScopedThreadRef, projectId: ProjectId | null) => {
    const { environmentId, threadId } = thread;
    const before = readThreadShell(thread);
    const result = await move({
      environmentId,
      input: {
        threadId,
        target: projectId === null ? { type: "scratch" } : { type: "project", projectId },
      },
    });
    if (result._tag === "Failure") {
      reportFailure(gt`Could not change the workspace.`, result);
      return;
    }
    const undo = async ({ projectId, branch, worktreePath }: NonNullable<typeof before>) => {
      const moved = await move({
        environmentId,
        input: { threadId, target: { type: "project", projectId } },
      });
      // The move cleared both, so the thread would otherwise come back in the project folder.
      const restored =
        moved._tag === "Failure"
          ? moved
          : await updateMetadata({ environmentId, input: { threadId, branch, worktreePath } });
      reportFailure(gt`Could not undo move`, restored);
    };
    const toastId = toastManager.add({
      type: "success",
      title: gt`Thread moved`,
      description:
        projectId === null
          ? gt`No project`
          : readProject(scopeProjectRef(environmentId, projectId))?.title,
      ...(before === null
        ? {}
        : {
            actionProps: {
              children: gt`Undo`,
              onClick: () => {
                toastManager.close(toastId);
                void undo(before);
              },
            },
            data: { actionVariant: "outline" },
          }),
    });
  };
}
