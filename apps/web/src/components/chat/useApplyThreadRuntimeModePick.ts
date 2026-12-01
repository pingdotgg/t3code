import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { RuntimeMode } from "@t3tools/contracts";
import { useContext } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { sendThreadRuntimeModePick } from "./threadRuntimeModePick";

/** Sets an existing thread's permission pick on the thread, so any next turn runs with it. */
export function useApplyThreadRuntimeModePick() {
  const registry = useContext(RegistryContext);
  const setRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    label: "change permissions",
  });
  return async (target: ComposerThreadTarget, mode: RuntimeMode) => {
    if (typeof target === "string") return;
    const threadKey = scopedThreadKey(target);
    const thread = registry.get(environmentThreadShells.threadShellAtom(target));
    if (!thread || useComposerDraftStore.getState().draftThreadsByThreadKey[threadKey]) return;
    await sendThreadRuntimeModePick({
      target,
      mode,
      serverConfig: registry
        .get(environmentPresentations.serverConfigsAtom)
        .get(target.environmentId),
      send: () =>
        setRuntimeMode({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, runtimeMode: mode, keepRunningTurn: true },
        }),
      onFailure: (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not change permissions")),
            description: m(
              msg("This thread keeps its current permissions. {detail}", {
                detail: thrownErrorMessage(error, m) ?? m(msg("Try again.")),
              }),
            ),
          }),
        );
      },
    });
  };
}
