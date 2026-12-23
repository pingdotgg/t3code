import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { projectEnvironment } from "../state/projects";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { reportProjectFailure } from "./useProjectGroupUpdate";

export function useOpenProjectCoordinator() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const open = useOrchestrationCommand(projectEnvironment.openCoordinator, {
    reportFailure: false,
  });
  return async ({ environmentId, projectId }: ScopedProjectRef, onOpened?: () => void) => {
    const result = await open({ environmentId, input: { projectId } });
    if (result._tag === "Failure") {
      reportProjectFailure(gt`Could not open project conversation`, result, m);
      return;
    }
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, result.value.threadId)),
    });
    onOpened?.();
  };
}
