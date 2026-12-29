import {
  collectInlineContextIds,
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
  useComposerDraftStore,
} from "../../composerDraftStore";
import { fileContextReference, imageContextReference } from "../../lib/composerContextRecords";
import { toastManager } from "../ui/toast";
import { composerImageDedupKey } from "./composerAttachmentFiles";

function ToastMessage({ message }: { readonly message: string | Msg }) {
  const m = useMessages();
  return m(message);
}

// Name, type and size can match an edited copy; only these prove two files are one.
function isSameFile(held: ComposerFileAttachment, file: ComposerFileAttachment): boolean {
  return (
    (file.file !== null && held.file === file.file) ||
    (file.uploadedAttachmentId !== undefined &&
      held.uploadedAttachmentId === file.uploadedAttachmentId &&
      held.uploadEnvironmentId === file.uploadEnvironmentId)
  );
}

/**
 * Returns attachments to a draft. A chip of one the draft already holds points to the held one, and
 * a file that only looks like a held one is kept beside it when the text has its chip.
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
  const onFileCapacityExceeded = (file: ComposerFileAttachment) =>
    dropped.push({ name: file.name, contextId: fileContextReference(file).contextId });
  store.addFiles(target, files, { onCapacityExceeded: onFileCapacityExceeded });

  const restored = store.getComposerDraft(target);
  const unresolved = new Set(collectInlineContextIds(restored?.prompt ?? ""));
  for (const { contextId } of dropped) unresolved.delete(contextId);
  for (const image of restored?.images ?? []) {
    unresolved.delete(imageContextReference(image).contextId);
  }
  for (const file of restored?.files ?? []) unresolved.delete(fileContextReference(file).contextId);

  const heldReferences = new Map<string, ComposerContextReference>();
  for (const image of images) {
    const { contextId } = imageContextReference(image);
    if (!unresolved.has(contextId)) continue;
    const key = composerImageDedupKey(image);
    const held = restored?.images.find((other) => composerImageDedupKey(other) === key);
    if (held) heldReferences.set(contextId, imageContextReference(held));
  }
  for (const file of files) {
    const { contextId } = fileContextReference(file);
    if (!unresolved.has(contextId)) continue;
    const held = store.getComposerDraft(target)?.files.find((other) => isSameFile(other, file));
    if (held) heldReferences.set(contextId, fileContextReference(held));
    else {
      store.addFiles(target, [file], {
        allowDuplicates: true,
        onCapacityExceeded: onFileCapacityExceeded,
      });
    }
  }
  if (restored && heldReferences.size > 0) {
    store.setPrompt(
      target,
      replaceComposerContextReferences(restored.prompt, ({ contextId, source }) => {
        const held = heldReferences.get(contextId);
        return held ? formatInlineContextReference(held) : source;
      }),
    );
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
