import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { getMessages, msg } from "gt-react";

import { cancelPreparingComposerImages } from "../components/chat/preparingComposerImages";
import { setPendingChatProviderSignIn } from "../components/chat/providerSignInStore";
import { abortSandboxDispatch } from "../components/chat/sandboxDispatchStore";
import {
  type ComposerThreadTarget,
  composerDraftHasUserContent,
  composerTargetKey,
  resolveComposerDraftKey,
  useComposerDraftStore,
} from "../composerDraftStore";
import { showThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { releaseDraftAttachments } from "./attachmentUploadQueue";

/** Drops a draft's content now, with no undo; staged uploads were already started, so release them. */
export function discardComposerDraftContent(target: ComposerThreadTarget): void {
  const store = useComposerDraftStore.getState();
  const key = resolveComposerDraftKey(store, target);
  cancelPreparingComposerImages(composerTargetKey(target));
  if (key !== null) cancelPreparingComposerImages(key);
  const draft = store.getComposerDraft(target);
  if (draft) {
    releaseDraftAttachments([...draft.images, ...draft.files]);
    for (const image of draft.images) {
      if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
    }
  }
  store.clearComposerContent(target);
}

export function discardComposerDraft(target: ComposerThreadTarget): void {
  const store = useComposerDraftStore.getState();
  const key = resolveComposerDraftKey(store, target);
  const draft = key === null ? undefined : store.draftsByThreadKey[key];
  if (key === null) return;
  const session = store.draftThreadsByThreadKey[key];
  if (!draft && !session) return;
  const logicalProjectKeys = Object.entries(store.logicalProjectDraftThreadKeyByLogicalProjectKey)
    .filter(([, draftKey]) => draftKey === key)
    .map(([logicalProjectKey]) => logicalProjectKey);
  const discardsSession = typeof target === "string";

  const claim = ThreadUndo.begin("discard", key);
  // The composer may key attachments by the target or by its resolved draft id; a late
  // compression under either would recreate the draft.
  cancelPreparingComposerImages(composerTargetKey(target));
  cancelPreparingComposerImages(key);
  if (discardsSession) {
    abortSandboxDispatch(key);
    setPendingChatProviderSignIn(key, null);
    store.clearDraftThread(target);
  } else {
    store.clearComposerContent(target);
  }

  const releaseDiscardedDraft = () => {
    if (!draft) return;
    releaseDraftAttachments([...draft.images, ...draft.files]);
    // Draft-session removal already revoked these previews.
    if (!discardsSession) {
      for (const image of draft.images) {
        if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
      }
    }
  };

  showThreadUndoNotice({
    action: "Discarded",
    claim,
    failureTitle: msg("Failed to restore draft"),
    undo: async () => {
      const current = useComposerDraftStore.getState().draftsByThreadKey[key];
      if (current && composerDraftHasUserContent(current)) {
        releaseDiscardedDraft();
        return AsyncResult.failure(
          Cause.fail(new Error((await getMessages())(msg("The draft has new content.")))),
        );
      }
      useComposerDraftStore.setState((state) => {
        const logicalProjectDraftThreadKeyByLogicalProjectKey = {
          ...state.logicalProjectDraftThreadKeyByLogicalProjectKey,
        };
        for (const logicalProjectKey of logicalProjectKeys) {
          logicalProjectDraftThreadKeyByLogicalProjectKey[logicalProjectKey] ??= key;
        }
        return {
          draftsByThreadKey: draft
            ? {
                ...state.draftsByThreadKey,
                [key]: discardsSession
                  ? {
                      ...draft,
                      images: draft.images.map((image) =>
                        image.previewUrl.startsWith("blob:")
                          ? { ...image, previewUrl: URL.createObjectURL(image.file) }
                          : image,
                      ),
                    }
                  : draft,
              }
            : state.draftsByThreadKey,
          draftThreadsByThreadKey: session
            ? { ...state.draftThreadsByThreadKey, [key]: session }
            : state.draftThreadsByThreadKey,
          logicalProjectDraftThreadKeyByLogicalProjectKey,
        };
      });
      return AsyncResult.success(undefined);
    },
    commit: releaseDiscardedDraft,
  });
}
