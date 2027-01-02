import {
  collectInlineContextIds,
  type ComposerContextReference,
  formatInlineContextReference,
  removeInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { isSameAttachmentFile } from "@t3tools/client-runtime/state/attachments";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { msg, type Msg, useMessages } from "gt-react";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { fileContextReference, imageContextReference } from "../../lib/composerContextRecords";
import { toastManager } from "../ui/toast";
import { composerImageDedupKey, isKnownSameContent } from "./composerAttachmentFiles";

function ToastMessage({ message }: { readonly message: string | Msg }) {
  const m = useMessages();
  return m(message);
}

/**
 * Returns attachments to a draft. A chip of one the draft already holds points to the held one, and
 * a file that only looks like a held one is kept beside it: it can be an edited copy.
 * Any past the per-message limit lose their chips and are named in a toast.
 */
export function restoreDraftAttachments(
  target: ComposerThreadTarget,
  images: ComposerImageAttachment[],
  files: ComposerFileAttachment[],
): void {
  const store = useComposerDraftStore.getState();
  const dropped: Array<{ readonly id: string; readonly name: string; readonly contextId: string }> =
    [];
  store.addImages(target, images, {
    onCapacityExceeded: (image) =>
      dropped.push({
        id: image.id,
        name: image.name,
        contextId: imageContextReference(image).contextId,
      }),
  });
  const onFileCapacityExceeded = (file: ComposerFileAttachment) =>
    dropped.push({ id: file.id, name: file.name, contextId: fileContextReference(file).contextId });
  store.addFiles(target, files, { onCapacityExceeded: onFileCapacityExceeded });

  const restored = store.getComposerDraft(target);
  const settledIds = new Set(
    [...dropped, ...(restored?.images ?? []), ...(restored?.files ?? [])].map(({ id }) => id),
  );
  const skippedImages = images.filter(({ id }) => !settledIds.has(id));
  const skippedFiles = files.filter(({ id }) => !settledIds.has(id));
  if (restored && skippedImages.length + skippedFiles.length > 0) {
    const chips = new Set(collectInlineContextIds(restored.prompt));
    const heldReferences = new Map<string, ComposerContextReference>();
    for (const image of skippedImages) {
      const { contextId } = imageContextReference(image);
      if (!chips.has(contextId)) continue;
      const key = composerImageDedupKey(image);
      const held = restored.images.find((other) => composerImageDedupKey(other) === key);
      if (held) heldReferences.set(contextId, imageContextReference(held));
    }
    for (const file of skippedFiles) {
      const { contextId } = fileContextReference(file);
      const held = store
        .getComposerDraft(target)
        ?.files.find(
          (other) =>
            isSameAttachmentFile(other, file) ||
            (other.file !== null &&
              file.file !== null &&
              isKnownSameContent(other.file, file.file)),
        );
      if (held) {
        if (chips.has(contextId)) heldReferences.set(contextId, fileContextReference(held));
      } else {
        store.addFiles(target, [file], {
          allowDuplicates: true,
          onCapacityExceeded: onFileCapacityExceeded,
        });
      }
    }
    if (heldReferences.size > 0) {
      store.setPrompt(
        target,
        replaceComposerContextReferences(restored.prompt, ({ contextId, source }) => {
          const held = heldReferences.get(contextId);
          return held ? formatInlineContextReference(held) : source;
        }),
      );
    }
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
