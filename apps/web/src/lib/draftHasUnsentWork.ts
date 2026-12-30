import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";

/** Whether a draft holds content, preparing images, pending keys or active dictation. */
export function draftHasUnsentWork(draftId: DraftId): boolean {
  const key = composerTargetKey(draftId);
  return (
    composerDraftHasUserContent(useComposerDraftStore.getState().getComposerDraft(draftId)) ||
    countPreparingComposerImages(key) > 0 ||
    hasPendingKeys(key) ||
    hasActiveVoiceInput(key)
  );
}
