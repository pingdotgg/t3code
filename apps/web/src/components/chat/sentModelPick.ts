import { watchSentModelPick } from "@t3tools/client-runtime/state/sent-model-pick";
import type { ModelSelection, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";

/** The model the user picked for an existing thread's next message, if any. */
export function readExplicitModelPick(target: ComposerThreadTarget): ModelSelection | undefined {
  if (typeof target === "string") return undefined;
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  return draft?.modelSelectionExplicit && draft.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
}

/** Releases the open thread's sent pick once its message's run took it. */
export function useReleaseSentModelPick(threadRef: ScopedThreadRef): void {
  const sent = useComposerDraftStore((store) => store.getComposerDraft(threadRef)?.sentModelPick);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the run can start from any client, or while this one is offline
  useEffect(() => {
    if (sent === undefined) return;
    return watchSentModelPick({
      registry: appAtomRegistry,
      sent,
      sequenceAtom: environmentThreadDetails.sequenceAtom(threadRef),
      threadAtom: environmentThreadDetails.quietThreadAtom(threadRef),
      threadShellAtom: environmentThreadShells.threadShellAtom(threadRef),
      onSettled: () =>
        useComposerDraftStore.getState().releaseModelSelection(threadRef, sent.modelSelection),
    });
  }, [sent, threadRef]);
}
