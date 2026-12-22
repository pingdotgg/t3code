import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { threadForkFailure } from "./threadForkFailure";
import { waitForThreadShell, watchShownPage } from "./threadForkNavigation";

export interface ForkFromRunOptions {
  readonly sourceThreadId: ThreadId;
  readonly runId: RunId;
  readonly destination?: "current" | "worktree";
  readonly workspaceThreadId?: ThreadId;
  readonly forkSettings?: {
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly branch: string | null;
  };
  readonly forkDestinationMenu?: {
    readonly projectId: ProjectId;
  } | null;
}

export function useForkFromRun(environmentId: EnvironmentId, sourceTitle: string) {
  const t = useUiTranslation();
  const forkFromRun = useAtomCommand(threadEnvironment.forkFromRun, { reportFailure: false });
  const forkToWorktree = useAtomCommand(threadEnvironment.forkToWorktree, { reportFailure: false });
  const selectDetail = useSelectWorkspaceDetail();
  const [busy, setBusy] = useState(false);

  const fork = (options: ForkFromRunOptions) => {
    if (busy) return;
    const targetThreadId = ThreadId.make(uuidv4());
    const stillOnSourcePage = watchShownPage();
    setBusy(true);
    void Haptics.selectionAsync();
    const title = t("{title} fork", { title: sourceTitle });
    const command =
      options.destination === "worktree" &&
      options.forkDestinationMenu != null &&
      options.forkSettings !== undefined
        ? forkToWorktree({
            environmentId,
            input: {
              sourceThreadId: options.sourceThreadId,
              ...(options.workspaceThreadId === undefined
                ? {}
                : { workspaceThreadId: options.workspaceThreadId }),
              targetThreadId,
              runId: options.runId,
              projectId: options.forkDestinationMenu.projectId,
              modelSelection: options.forkSettings.modelSelection,
              runtimeMode: options.forkSettings.runtimeMode,
              interactionMode: options.forkSettings.interactionMode,
              baseRef: options.forkSettings.branch ?? "HEAD",
              title,
              creationSource: "mobile",
            },
          })
        : forkFromRun({
            environmentId,
            input: {
              sourceThreadId: options.sourceThreadId,
              ...(options.workspaceThreadId === undefined
                ? {}
                : { workspaceThreadId: options.workspaceThreadId }),
              targetThreadId,
              runId: options.runId,
              title,
              creationSource: "mobile",
            },
          });

    void command
      .then(async (result) => {
        if (result._tag !== "Success") {
          const failure = threadForkFailure(result.cause, t);
          if (failure) Dialog.alert(failure.title, failure.message);
          return;
        }
        const targetThreadReady = await waitForThreadShell(
          scopeThreadRef(environmentId, targetThreadId),
        );
        if (!targetThreadReady) {
          Dialog.alert(
            t("Fork created"),
            t(
              "Its thread data did not reach this client. Reconnect and try opening it from the thread list.",
            ),
          );
          return;
        }
        if (!stillOnSourcePage()) return;
        selectDetail({
          name: "Thread",
          params: { environmentId, threadId: targetThreadId },
        });
      })
      .finally(() => setBusy(false));
  };

  return { fork, busy };
}
