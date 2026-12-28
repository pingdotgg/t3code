import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, useMessages } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

/** Stops one run an agent started; the toast carries the server's account of what happened. */
export function useStopMemoryRun(environmentId: EnvironmentId) {
  const m = useMessages();
  const stopRun = useAtomCommand(serverEnvironment.memoryStopRun);
  const canStopRun = useAtomValue(serverEnvironment.memoryStopRun.permissionAtom(environmentId));
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  const stopMemoryRun = async (threadId: ThreadId, runId: string) => {
    if (!canStopRun || stoppingRunId !== null) return;
    setStoppingRunId(runId);
    const result = await stopRun({ environmentId, input: { threadId, runId } });
    setStoppingRunId(null);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: m(msg("Could not stop the run")),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
      });
      return;
    }
    toastManager.add({
      type: result.value.stopped ? "success" : "warning",
      title: result.value.message,
    });
  };
  return { canStopRun, stoppingRunId, stopMemoryRun };
}
