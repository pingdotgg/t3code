import {
  kinComposerDraftGoesWith,
  kinComposerDraftKey,
  kinDraftJoin,
  kinDraftPrefill,
  KIN_COMPOSER_DRAFT_PREFIX,
} from "@t3tools/client-runtime/kin/kinDraft";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";

/** A Kin chat's words and files sit in T3's composer drafts, which outlast a reload, as on the phone. */
export const kinAttachmentTarget = (draftKey: string) =>
  DraftId.make(kinComposerDraftKey(draftKey));

const draftText = (state: ReturnType<typeof useComposerDraftStore.getState>, draftKey: string) =>
  state.draftsByThreadKey[kinComposerDraftKey(draftKey)]?.prompt ?? "";

export const kinDraftAtom = Atom.family((key: string) =>
  Atom.writable(
    (get) => {
      get.addFinalizer(
        useComposerDraftStore.subscribe((state, previous) => {
          const text = draftText(state, key);
          if (text !== draftText(previous, key)) get.setSelf(text);
        }),
      );
      return draftText(useComposerDraftStore.getState(), key);
    },
    (_ctx, text: string) =>
      useComposerDraftStore.getState().setPrompt(kinAttachmentTarget(key), text),
  ).pipe(Atom.keepAlive, Atom.withLabel("kin:draft")),
);

/** A picture or file still being written to storage, or a file, would not come back whole. */
export function hasUnsentKinDraft(): boolean {
  for (const [key, draft] of Object.entries(useComposerDraftStore.getState().draftsByThreadKey)) {
    if (!key.startsWith(KIN_COMPOSER_DRAFT_PREFIX)) continue;
    if (draft.prompt.trim().length > 0 || draft.images.length + draft.files.length > 0) return true;
  }
  return false;
}
export { kinDraftKey } from "@t3tools/client-runtime/kin/kinDraft";

/** A host removed from this browser takes its unsent drafts with it (`kinDraftGoesWith`). */
export function clearKinDraftsEnvironment(environmentId: EnvironmentId) {
  const store = useComposerDraftStore.getState();
  for (const key of Object.keys(store.draftsByThreadKey)) {
    if (kinComposerDraftGoesWith(key, environmentId)) store.clearComposerContent(DraftId.make(key));
  }
}

/** Readies a message in a chat's box for the owner to send, unless it is already there. */
export function prefillKinDraft(
  environmentId: EnvironmentId,
  orgId: string,
  chatId: string,
  body: string,
) {
  const atom = kinDraftAtom(`${environmentId}:${orgId}:${chatId}`);
  appAtomRegistry.set(atom, kinDraftPrefill(appAtomRegistry.get(atom), body));
}

/** Puts an unsent body back in the draft, ahead of anything typed since. */
export function restoreDraft(key: string, body: string) {
  const atom = kinDraftAtom(key);
  appAtomRegistry.set(atom, kinDraftJoin(appAtomRegistry.get(atom), body));
}
