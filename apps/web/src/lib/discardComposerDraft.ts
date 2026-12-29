import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react";

import { cancelPreparingComposerImages } from "../components/chat/preparingComposerImages";
import {
  type ComposerThreadTarget,
  type DraftId,
  composerDraftHasUserContent,
  composerTargetKey,
  isFollowUpDraft,
  markFollowUpDraft,
  resolveComposerDraftKey,
  useComposerDraftStore,
} from "../composerDraftStore";
import { showThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { releaseDraftAttachments } from "./attachmentUploadQueue";
import { cancelRawRecordingMatching } from "../speech/voiceInputSession";

// A draft may have become a thread since the attachment started preparing.
function cancelPendingAttachments(target: ComposerThreadTarget, key: string | null) {
  const targetKey = composerTargetKey(target);
  cancelPreparingComposerImages(targetKey);
  if (key !== null && key !== targetKey) cancelPreparingComposerImages(key);
  cancelRawRecordingMatching((owner) => {
    if (owner === targetKey || owner === key) return true;
    const promoted = useComposerDraftStore.getState().promotedDraftRedirects[owner];
    return promoted !== undefined && composerTargetKey(promoted) === targetKey;
  });
}

/** Drops a draft's content now, with no undo; staged uploads were already started, so release them. */
export function discardComposerDraftContent(target: ComposerThreadTarget): void {
  const store = useComposerDraftStore.getState();
  const key = resolveComposerDraftKey(store, target);
  cancelPendingAttachments(target, key);
  const draft = store.getComposerDraft(target);
  if (draft) {
    releaseDraftAttachments([...draft.images, ...draft.files]);
    for (const image of draft.images) {
      if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
    }
  }
  store.clearComposerContent(target);
}

/** Discards a new chat that was never sent, with an undo notice. */
export function discardComposerDraft(draftId: DraftId): void {
  const store = useComposerDraftStore.getState();
  const key = resolveComposerDraftKey(store, draftId);
  const draft = key === null ? undefined : store.draftsByThreadKey[key];
  if (key === null) return;
  const session = store.draftThreadsByThreadKey[key];
  if (!draft && !session) return;
  const logicalProjectKeys = Object.entries(store.logicalProjectDraftThreadKeyByLogicalProjectKey)
    .filter(([, draftKey]) => draftKey === key)
    .map(([logicalProjectKey]) => logicalProjectKey);

  const wasFollowUpDraft = isFollowUpDraft(draftId);
  const claim = ThreadUndo.begin("discard", key);
  cancelPendingAttachments(draftId, key);
  store.clearDraftThread(draftId);

  const releaseDiscardedDraft = () => {
    if (draft) releaseDraftAttachments([...draft.images, ...draft.files]);
  };

  showThreadUndoNotice({
    action: "Discarded",
    claim,
    failureTitle: msg("Failed to restore draft"),
    undo: async () => {
      const current = useComposerDraftStore.getState().draftsByThreadKey[key];
      if (current && composerDraftHasUserContent(current)) {
        return {
          _tag: "Refused" as const,
          message: (await getMessages())(msg("The draft has new content.")),
        };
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
                [key]: {
                  ...draft,
                  // Clearing the draft thread revoked these previews.
                  images: draft.images.map((image) =>
                    image.previewUrl.startsWith("blob:")
                      ? { ...image, previewUrl: URL.createObjectURL(image.file) }
                      : image,
                  ),
                },
              }
            : state.draftsByThreadKey,
          draftThreadsByThreadKey: session
            ? { ...state.draftThreadsByThreadKey, [key]: session }
            : state.draftThreadsByThreadKey,
          logicalProjectDraftThreadKeyByLogicalProjectKey,
        };
      });
      if (wasFollowUpDraft) markFollowUpDraft(draftId);
      return AsyncResult.success(undefined);
    },
    commit: releaseDiscardedDraft,
  });
}
