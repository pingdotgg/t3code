import { watchSentModelPick } from "@t3tools/client-runtime/state/sent-model-pick";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { environmentThreadDetails, environmentThreadShells } from "./threads";
import { releaseSentModelPick, useComposerDraftSettings } from "./use-composer-drafts";

/** Releases the open thread's sent pick once its message's run took it. */
export function useReleaseSentModelPick(ref: ScopedThreadRef | null): void {
  const draftKey = ref === null ? null : scopedThreadKey(ref.environmentId, ref.threadId);
  const { sentModelPick: sent } = useComposerDraftSettings(draftKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the run can start from any client, or while this one is asleep
  useEffect(() => {
    if (ref === null || draftKey === null || sent === undefined) return;
    return watchSentModelPick({
      registry: appAtomRegistry,
      sent,
      sequenceAtom: environmentThreadDetails.sequenceAtom(ref),
      threadAtom: environmentThreadDetails.quietThreadAtom(ref),
      threadShellAtom: environmentThreadShells.threadShellAtom(ref),
      onSettled: () => releaseSentModelPick(draftKey, sent),
    });
  }, [draftKey, ref, sent]);
}
