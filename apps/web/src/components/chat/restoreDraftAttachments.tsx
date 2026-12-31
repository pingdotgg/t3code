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
  composerFileDedupKey,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { fileContextReference, imageContextReference } from "../../lib/composerContextRecords";
import { toastManager } from "../ui/toast";
import { composerFilesHaveSameBytes, composerImageDedupKey } from "./composerAttachmentFiles";
import { pendingDraftWork } from "./pendingDraftWork";

function ToastMessage({ message }: { readonly message: string | Msg }) {
  const m = useMessages();
  return m(message);
}

type DroppedAttachment = { readonly id: string; readonly name: string; readonly contextId: string };

function reportUnrestored(
  target: ComposerThreadTarget,
  dropped: ReadonlyArray<DroppedAttachment>,
): void {
  if (dropped.length === 0) return;
  const store = useComposerDraftStore.getState();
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

/**
 * Adds a file to a draft that holds one with its name, type and size, unless their bytes match
 * too. The draft's send waits for the read. A held file restored after a reload has no bytes to
 * compare, so it never counts as a repeat. Resolves to whether the file joined the draft.
 */
export async function addFileUnlessRepeated(
  target: ComposerThreadTarget,
  file: ComposerFileAttachment,
): Promise<boolean> {
  const store = useComposerDraftStore.getState();
  let added = false;
  await pendingDraftWork.stageAttachment(composerTargetKey(target), async () => {
    // Another file can join the draft during a read, so read until no lookalike is left unread.
    const compared = new Set<string>([file.id]);
    const nextHeld = () =>
      store
        .getComposerDraft(target)
        ?.files.find(
          (held) =>
            !compared.has(held.id) && composerFileDedupKey(held) === composerFileDedupKey(file),
        );
    for (let held = nextHeld(); held; held = nextHeld()) {
      compared.add(held.id);
      if (
        isSameAttachmentFile(held, file) ||
        (held.file !== null &&
          file.file !== null &&
          (await composerFilesHaveSameBytes(held.file, file.file)))
      ) {
        return true;
      }
    }
    const dropped: DroppedAttachment[] = [];
    added =
      store.addFiles(target, [file], {
        allowDuplicates: true,
        onCapacityExceeded: () =>
          dropped.push({
            id: file.id,
            name: file.name,
            contextId: fileContextReference(file).contextId,
          }),
      }).addedIds.length > 0;
    reportUnrestored(target, dropped);
    return added;
  });
  return added;
}

/**
 * Returns attachments to a draft. A chip of one the draft already holds points to the held one, and
 * a file that only looks like a held one is kept beside it when the text has its chip. Without a
 * chip its bytes decide: the result maps each such file's id to whether it joined the draft.
 * Any past the per-message limit lose their chips and are named in a toast.
 */
export function restoreDraftAttachments(
  target: ComposerThreadTarget,
  images: ComposerImageAttachment[],
  files: ComposerFileAttachment[],
): ReadonlyMap<string, Promise<boolean>> {
  const store = useComposerDraftStore.getState();
  const dropped: DroppedAttachment[] = [];
  const comparing = new Map<string, Promise<boolean>>();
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
        ?.files.find((other) => isSameAttachmentFile(other, file));
      if (!chips.has(contextId)) {
        // A question's files have no chips. An edited copy keeps its name, type and size.
        if (!held) comparing.set(file.id, addFileUnlessRepeated(target, file));
        continue;
      }
      if (held) heldReferences.set(contextId, fileContextReference(held));
      else {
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

  reportUnrestored(target, dropped);
  return comparing;
}
