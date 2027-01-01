import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../composerDraftStore";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";

/** Whether a draft holds content, preparing images, pending keys or active dictation. */
export function draftHasUnsentWork(target: ComposerThreadTarget): boolean {
  const key = composerTargetKey(target);
  return (
    composerDraftHasUserContent(useComposerDraftStore.getState().getComposerDraft(target)) ||
    countPreparingComposerImages(key) > 0 ||
    hasPendingKeys(key) ||
    hasActiveVoiceInput(key)
  );
}
