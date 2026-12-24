import { RegistryContext } from "@effect/atom-react";
import { applyRuntimeModePick } from "@t3tools/client-runtime/state/runtime-mode-pick";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useMessages } from "gt-react";
import { useContext } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * Applies a permission pick held in a thread's draft; see `applyRuntimeModePick`. Without a pick,
 * it takes up the one the draft kept through a reload, if any.
 */
export function useApplyThreadRuntimeModePick() {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const setRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    label: "change permissions",
  });
  return (threadRef: ScopedThreadRef, made: RuntimeMode | null) => {
    const held = () => useComposerDraftStore.getState().getComposerDraft(threadRef)?.runtimeMode;
    const pick = made ?? held();
    if (!pick) return;
    applyRuntimeModePick({
      registry,
      threadRef,
      threadShellAtom: environmentThreadShells.threadShellAtom,
      shellStateAtom: environmentShell.stateValueAtom,
      pick,
      resumed: made === null,
      held,
      release: () => useComposerDraftStore.getState().setRuntimeMode(threadRef, null),
      save: setRuntimeMode,
      sentWithNextMessage: true,
      tell: (type, title, description) =>
        toastManager.add(
          stackedThreadToast({
            type,
            title,
            description,
            ...(type === "info" && made === null && { data: { threadRef } }),
          }),
        ),
      m,
    });
  };
}
