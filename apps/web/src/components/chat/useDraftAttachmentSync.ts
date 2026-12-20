import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
  composerFileNeedsReattach,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { releaseAttachmentUpload, startAttachmentUpload } from "../../lib/attachmentUploadQueue";
import { readVoiceRecording } from "../../lib/voiceRecordingStore";
import {
  attachmentsToReleaseOnUploadCapabilityLoss,
  fileFitsUploadLimit,
} from "./composerAttachmentFiles";
import { serializeComposerImages } from "./composerImagePersistence";

/**
 * Keeps a draft's attachments uploaded and its images saved, for every composer that shows the
 * draft. Two composers on one draft both run it: starting an upload twice starts it once.
 */
export function useDraftAttachmentSync(input: {
  readonly attachmentUploadsCapabilityKnown: boolean;
  readonly supportsAttachmentUploads: boolean;
  readonly maxFileAttachmentBytes: number | null;
  readonly canOperateThread: boolean;
  readonly environmentId: EnvironmentId;
  readonly attachmentDraftTarget: ScopedThreadRef | DraftId;
  readonly composerImages: ReadonlyArray<ComposerImageAttachment>;
  readonly composerFiles: ReadonlyArray<ComposerFileAttachment>;
}): void {
  const {
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
    canOperateThread,
    environmentId,
    attachmentDraftTarget,
    composerImages,
    composerFiles,
  } = input;
  const clearComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.clearPersistedAttachments,
  );
  const syncComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.syncPersistedAttachments,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const restoreComposerDraftFileBytes = useComposerDraftStore((store) => store.restoreFileBytes);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores saved voice recordings from IndexedDB and starts or releases server attachment uploads as upload capability, limits and draft attachments change
  useEffect(() => {
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
    };
    // In-app recordings keep their bytes in IndexedDB, so a reload restores them instead of asking to reattach.
    for (const file of composerFiles.filter(composerFileNeedsReattach)) {
      void readVoiceRecording(file).then((recovered) => {
        if (!cancelled && recovered) {
          restoreComposerDraftFileBytes(attachmentDraftTarget, file.id, recovered);
        }
      });
    }
    if (!attachmentUploadsCapabilityKnown) {
      return cancel;
    }
    if (!supportsAttachmentUploads) {
      // Reconnect or version skew can hide upload support; retain hydrated uploads.
      for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss([
        ...composerImages,
        ...composerFiles,
      ])) {
        releaseAttachmentUpload(attachment.id);
      }
      return cancel;
    }
    if (!canOperateThread) return cancel;
    const fitsLimit = (file: ComposerFileAttachment) =>
      fileFitsUploadLimit(file, maxFileAttachmentBytes, environmentId);
    const invalidFiles = composerFiles.filter((file) => !fitsLimit(file));
    for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss(invalidFiles)) {
      releaseAttachmentUpload(attachment.id);
    }
    const uploadableFiles = composerFiles.filter(fitsLimit);
    const uploadableAttachments = [...composerImages, ...uploadableFiles];
    for (const attachment of uploadableAttachments) {
      if (attachment.type === "file" && composerFileNeedsReattach(attachment)) {
        continue;
      }
      startAttachmentUpload({
        environmentId,
        image: attachment,
        draftTarget: attachmentDraftTarget,
      });
    }
    return cancel;
  }, [
    attachmentUploadsCapabilityKnown,
    attachmentDraftTarget,
    canOperateThread,
    composerFiles,
    composerImages,
    environmentId,
    maxFileAttachmentBytes,
    restoreComposerDraftFileBytes,
    supportsAttachmentUploads,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads draft images as data URLs and persists them to the draft store, dropping stale results on cleanup
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (composerImages.length === 0) {
        clearComposerDraftPersistedAttachments(attachmentDraftTarget);
        return;
      }
      const getPersistedAttachmentsForThread = () =>
        getComposerDraft(attachmentDraftTarget)?.persistedAttachments ?? [];
      try {
        const currentPersistedAttachments = getPersistedAttachmentsForThread();
        const serialized = await serializeComposerImages(
          composerImages,
          currentPersistedAttachments,
        );
        if (cancelled) return;
        syncComposerDraftPersistedAttachments(attachmentDraftTarget, serialized);
      } catch {
        const currentImageIds = new Set(composerImages.map((image) => image.id));
        const fallbackPersistedAttachments = getPersistedAttachmentsForThread();
        const fallbackPersistedIds: Array<string> = [];
        for (const attachment of fallbackPersistedAttachments) {
          if (currentImageIds.has(attachment.id)) {
            fallbackPersistedIds.push(attachment.id);
          }
        }
        const fallbackPersistedIdSet = new Set(fallbackPersistedIds);
        const fallbackAttachments = fallbackPersistedAttachments.filter((attachment) =>
          fallbackPersistedIdSet.has(attachment.id),
        );
        if (cancelled) return;
        syncComposerDraftPersistedAttachments(attachmentDraftTarget, fallbackAttachments);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    attachmentDraftTarget,
    clearComposerDraftPersistedAttachments,
    composerImages,
    getComposerDraft,
    syncComposerDraftPersistedAttachments,
  ]);
}
