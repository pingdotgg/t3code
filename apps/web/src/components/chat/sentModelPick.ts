import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  forgetSentModelPick,
  queuedModelPick,
  rememberSentModelPick,
  sentModelPicksAtom,
} from "@t3tools/client-runtime/state/sent-model-picks";
import { threadHasCaughtUpTo } from "@t3tools/client-runtime/state/threads";
import type {
  ModelSelection,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useEffect } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";

/** The model the user picked for an existing thread's next message, if any. */
export function readExplicitModelPick(target: ComposerThreadTarget): ModelSelection | undefined {
  if (typeof target === "string") return undefined;
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  return draft?.modelSelectionExplicit && draft.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
}

/**
 * Releases a pick the server accepted with a message. One queued behind other work stays in the
 * composer until its run leaves the queue, since a follow-up naming the thread's model undoes it.
 */
export function releaseSentModelPick(
  threadRef: ScopedThreadRef,
  pick: ModelSelection,
  queued?: { readonly messageId: string; readonly sequence: number | undefined },
): void {
  if (queued) {
    rememberSentModelPick(appAtomRegistry, scopedThreadKey(threadRef), {
      ...queued,
      modelSelection: pick,
    });
  } else {
    useComposerDraftStore.getState().releaseModelSelection(threadRef, pick);
  }
}

export function useReleaseStartedModelPick(
  threadRef: ScopedThreadRef,
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs"> | null,
): void {
  const sent = useAtomValue(sentModelPicksAtom)[scopedThreadKey(threadRef)];
  const messages = projection?.messages;
  const runs = projection?.runs;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the run can start from any client, or while this one is offline
  useEffect(() => {
    if (sent === undefined || runs === undefined || queuedModelPick(sent, runs)) return;
    const sequence = appAtomRegistry.get(environmentThreadDetails.sequenceAtom(threadRef));
    if (!threadHasCaughtUpTo(sent, { sequence, messages })) return;
    // Released by identity, so a newer pick stays.
    useComposerDraftStore.getState().releaseModelSelection(threadRef, sent.modelSelection);
    forgetSentModelPick(appAtomRegistry, scopedThreadKey(threadRef));
  }, [messages, runs, sent, threadRef]);
}
