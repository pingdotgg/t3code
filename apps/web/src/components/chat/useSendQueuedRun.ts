import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { queuedSkillRestart } from "@t3tools/client-runtime/state/thread-execution";
import type { ThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, useMessages } from "gt-react";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function useSendQueuedRun() {
  const m = useMessages();
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, { reportFailure: false });
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun, { reportFailure: false });
  return async (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    queuedRunId: RunId,
    activeRun: ThreadQueueWorkflowState["activeRun"],
  ) => {
    const result = activeRun
      ? await promote({
          environmentId,
          input: { threadId, queuedRunId, targetRunId: activeRun.id },
        })
      : await resume({ environmentId, input: { threadId, runId: queuedRunId } });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    const restart = queuedSkillRestart(error, activeRun, m);
    const showError = (cause: unknown) =>
      toastManager.add({
        type: "error",
        title: m(msg("Could not send queued message")),
        description: errorDisplayMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    if (!restart) {
      showError(error);
      return;
    }
    const id = toastManager.add(
      stackedThreadToast({
        type: "info",
        title: restart.title,
        description: restart.message,
        timeout: 12000,
        data: {
          secondaryActionProps: {
            children: restart.cancelText,
            onClick: () => toastManager.close(id),
          },
        },
        actionProps: {
          children: restart.confirmText,
          onClick: async () => {
            toastManager.close(id);
            const retry = await promote({
              environmentId,
              input: { threadId, queuedRunId, ...restart.input },
            });
            if (retry._tag === "Failure" && !isAtomCommandInterrupted(retry)) {
              showError(squashAtomCommandFailure(retry));
            }
          },
        },
      }),
    );
  };
}
