import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadActions } from "../../hooks/useThreadActions";
import { readLocalApi } from "../../localApi";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";

type FleetThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">;

/** What the board can do to a thread: the same commands the chat and sidebar run. */
export function useFleetBoardActions() {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const { settleThread, archiveThread } = useThreadActions();
  const confirmThreadArchive = useClientSettings((settings) => settings.confirmThreadArchive);

  const reportFailure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), resolve) ?? gt`An error occurred.`,
      }),
    );
  };

  return {
    open: (thread: FleetThread) =>
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
      }),
    stop: async (thread: FleetThread) =>
      reportFailure(
        gt`Could not stop the thread`,
        await interruptTurn({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        }),
      ),
    settle: async (thread: FleetThread) =>
      reportFailure(
        gt`Failed to settle thread`,
        await settleThread(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    archive: async (thread: FleetThread) => {
      if (
        confirmThreadArchive &&
        !(await readLocalApi()?.dialogs.confirm(gt`Archive thread "${{ title: thread.title }}"?`))
      ) {
        return;
      }
      reportFailure(
        gt`Failed to archive thread`,
        await archiveThread(scopeThreadRef(thread.environmentId, thread.id)),
      );
    },
    copy: async (text: string) => {
      try {
        await writeTextToClipboard(text);
        toastManager.add({ type: "success", title: gt`Copied statuses` });
      } catch {
        toastManager.add({ type: "error", title: gt`Could not copy statuses` });
      }
    },
  };
}

export type FleetBoardActions = ReturnType<typeof useFleetBoardActions>;
