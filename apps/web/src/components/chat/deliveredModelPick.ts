import {
  deliveredModelPickApplies,
  type DeliveredModelPick,
} from "@t3tools/client-runtime/state/thread-workflows";
import type { ModelSelection, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";

/**
 * Releases a pick the server holds once the message it was sent with no longer waits to start,
 * so the thread's model shows again even when this client never sees the thread on the pick.
 * Until then the pick stays in the draft for follow-ups. A pick made since is another object and
 * is left alone. The watch lasts only while that message waits.
 */
export function releaseModelPickOnceStarted(
  threadRef: ScopedThreadRef,
  pick: ModelSelection,
  delivered: DeliveredModelPick,
): void {
  const appliesAtom = Atom.make((get) =>
    deliveredModelPickApplies(delivered, {
      sequence: get(environmentThreadDetails.sequenceAtom(threadRef)),
      workflow: get(environmentThreadDetails.queueWorkflowAtom(threadRef)),
    }),
  );
  const settle = (applies: boolean) => {
    if (applies) return;
    unsubscribe();
    useComposerDraftStore.getState().releaseModelSelection(threadRef, pick);
  };
  const unsubscribe = appAtomRegistry.subscribe(appliesAtom, settle);
  settle(appAtomRegistry.get(appliesAtom));
}
