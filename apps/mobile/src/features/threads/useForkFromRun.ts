import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { ThreadId, type EnvironmentId, type RunId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell, watchShownPage } from "./threadForkNavigation";

export function useForkFromRun() {
  const gt = useGT();
  const forkFromRun = useAtomCommand(threadEnvironment.forkFromRun, "fork from response");
  const selectDetail = useSelectWorkspaceDetail();
  const [busy, setBusy] = useState(false);

  const fork = async (input: {
    readonly environmentId: EnvironmentId;
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
    readonly sourceTitle: string;
  }): Promise<void> => {
    if (busy) return;
    const targetThreadId = ThreadId.make(uuidv4());
    const stillOnSourcePage = watchShownPage();
    setBusy(true);
    void Haptics.selectionAsync();
    const result = await forkFromRun({
      environmentId: input.environmentId,
      input: {
        sourceThreadId: input.sourceThreadId,
        targetThreadId,
        runId: input.runId,
        title: gt`${{ title: input.sourceTitle }} fork`,
        creationSource: "mobile",
      },
    });
    if (isAtomCommandInterrupted(result)) {
      setBusy(false);
      return;
    }
    if (result._tag !== "Success") {
      setBusy(false);
      Dialog.alert(
        gt`Could not confirm fork`,
        gt`Reconnect and check the thread list before trying again.`,
      );
      return;
    }
    const targetThreadReady = await waitForThreadShell(
      scopeThreadRef(input.environmentId, targetThreadId),
    );
    setBusy(false);
    if (!targetThreadReady) {
      Dialog.alert(
        gt`Fork created`,
        gt`Its thread data did not reach this client. Reconnect and try opening it from the thread list.`,
      );
      return;
    }
    if (!stillOnSourcePage()) return;
    selectDetail({
      name: "Thread",
      params: { environmentId: input.environmentId, threadId: targetThreadId },
    });
  };

  return { busy, fork };
}
