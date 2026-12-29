import {
  type ComposerContextReference,
  formatInlineContextReference,
  removeInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { msg, type Msg, useMessages } from "gt-react";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  composerFileDedupKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { fileContextReference, imageContextReference } from "../../lib/composerContextRecords";
import { toastManager } from "../ui/toast";
import { composerImageDedupKey } from "./composerAttachmentFiles";

function ToastMessage({ message }: { readonly message: string | Msg }) {
  const m = useMessages();
  return m(message);
}

/** For each attachment the draft skipped as a copy of one it holds: its context id and the held one's reference. */
function skippedCopies<T extends { readonly id: string }>(
  restored: ReadonlyArray<T>,
  held: ReadonlyArray<T>,
  dedupKey: (attachment: T) => string,
  reference: (attachment: T) => ComposerContextReference,
): Array<[contextId: string, held: ComposerContextReference]> {
  const heldIds = new Set(held.map(({ id }) => id));
  return restored.flatMap((attachment) => {
    if (heldIds.has(attachment.id)) return [];
    const key = dedupKey(attachment);
    const copy = held.find((other) => dedupKey(other) === key);
    return copy ? [[reference(attachment).contextId, reference(copy)]] : [];
  });
}

/**
 * Returns attachments to a draft. Chips of one the draft already holds a copy of point to that copy.
 * Any past the per-message limit lose their chips and are named in a toast.
 */
export function restoreDraftAttachments(
  target: ComposerThreadTarget,
  images: ComposerImageAttachment[],
  files: ComposerFileAttachment[],
): void {
  const store = useComposerDraftStore.getState();
  const dropped: Array<{ readonly name: string; readonly contextId: string }> = [];
  store.addImages(target, images, {
    onCapacityExceeded: (image) =>
      dropped.push({ name: image.name, contextId: imageContextReference(image).contextId }),
  });
  store.addFiles(target, files, {
    onCapacityExceeded: (file) =>
      dropped.push({ name: file.name, contextId: fileContextReference(file).contextId }),
  });
  const draft = store.getComposerDraft(target);
  const copies = new Map([
    ...skippedCopies(images, draft?.images ?? [], composerImageDedupKey, imageContextReference),
    ...skippedCopies(files, draft?.files ?? [], composerFileDedupKey, fileContextReference),
  ]);
  if (draft && copies.size > 0) {
    const repointed = replaceComposerContextReferences(draft.prompt, ({ contextId, source }) => {
      const held = copies.get(contextId);
      return held ? formatInlineContextReference(held) : source;
    });
    if (repointed !== draft.prompt) store.setPrompt(target, repointed);
  }
  if (dropped.length === 0) return;
  const prompt = store.getComposerDraft(target)?.prompt ?? "";
  const chipFreePrompt = removeInlineContextReference(
    prompt,
    new Set(dropped.map(({ contextId }) => contextId)),
  ).prompt;
  if (chipFreePrompt !== prompt) store.setPrompt(target, chipFreePrompt);
  const names = dropped.map(({ name }) => name).join(", ");
  // Elements, because some callers run outside React, where resolving a message is async.
  // Not scoped to the thread: a side chat docked beside its parent is not the route's thread.
  toastManager.add({
    type: "warning",
    title: <ToastMessage message={msg("Some attachments were not restored")} />,
    description: (
      <ToastMessage
        message={msg`${{ names }} could not be restored: the composer is at its ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}-attachment limit.`}
      />
    ),
  });
}
