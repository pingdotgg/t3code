import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { askThreadToMove } from "@t3tools/client-runtime/host-pressure-relief";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useState } from "react";

import { newMessageId } from "../../lib/utils";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { toastManager } from "../ui/toast";

/** Stops the thread and sends its agent the request, then opens the thread, where the move card appears. */
export function useAskThreadToMove(thread: EnvironmentThreadShell) {
  const m = useMessages();
  const navigate = useNavigate();
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [asking, setAsking] = useState(false);
  const askToMove = async (request: string, onAsked: () => void) => {
    setAsking(true);
    const result = await askThreadToMove({
      thread,
      request,
      messageId: newMessageId(),
      creationSource: "web",
      interruptTurn,
      startTurn,
    });
    setAsking(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: m(msg("Could not ask the agent to move")),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
      });
      return;
    }
    onAsked();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  };
  return { asking, askToMove };
}
