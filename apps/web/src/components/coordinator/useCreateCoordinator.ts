import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type ModelSelection } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { create } from "zustand";
import { newThreadId } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { waitForThreadShell } from "~/state/entities";
import { readEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";
import { buildCoordinatorThreadTitle } from "./coordinatorHub.logic";
import { useCoordinatorHubStore } from "./coordinatorHubStore";

const usePendingCoordinators = create<ReadonlySet<string>>(() => new Set());

export function useCreatingCoordinator(key: string | undefined) {
  return usePendingCoordinators((keys) => key !== undefined && keys.has(key));
}

export function useCreateCoordinator() {
  const gt = useGT();
  const createThreadCommand = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  return async (projectGroup: SidebarProjectSnapshot, modelSelection: ModelSelection) => {
    const primaryProject = projectGroup.memberProjects[0];
    const key = projectGroup.projectKey;
    if (
      !primaryProject ||
      usePendingCoordinators.getState().has(key) ||
      !readEnvironmentScope(primaryProject.environmentId, AuthOrchestrationOperateScope)
    )
      return false;
    usePendingCoordinators.setState((keys) => new Set(keys).add(key), true);
    const run = async () => {
      const threadId = newThreadId();
      const result = await createThreadCommand({
        environmentId: primaryProject.environmentId,
        input: {
          threadId,
          projectId: primaryProject.id,
          title: buildCoordinatorThreadTitle(projectGroup.displayName),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        },
      });
      if (result._tag === "Success") {
        const nextRef = scopeThreadRef(primaryProject.environmentId, threadId);
        useCoordinatorHubStore.getState().setProjectCoordinator(projectGroup.projectKey, nextRef);
        await waitForThreadShell(nextRef, 4_000);
        return true;
      }
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not start Coordinator thread`,
          ...(error instanceof Error ? { description: error.message } : {}),
        });
      }
      return false;
    };
    return run().finally(() => {
      usePendingCoordinators.setState((keys) => {
        const next = new Set(keys);
        next.delete(key);
        return next;
      }, true);
    });
  };
}
