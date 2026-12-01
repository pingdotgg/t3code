import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RuntimeMode } from "@t3tools/contracts";
import { useContext } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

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
    // The thread's own mode shows once this pick is settled; a newer pick keeps waiting.
    const release = () => {
      const store = useComposerDraftStore.getState();
      if (store.draftsByThreadKey[threadKey]?.runtimeMode === mode) {
        store.setRuntimeMode(target, null);
      }
    };
    if (thread.runtimeMode === mode) {
      release();
      return;
    }
    const result = await setRuntimeMode({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, runtimeMode: mode, keepRunningTurn: true },
    });
    if (result._tag === "Success") {
      release();
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      release();
      const error = squashAtomCommandFailure(result);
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
    }
  };
}
