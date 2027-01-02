import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextId,
  EnvironmentContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import { useEffect, useState } from "react";

import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import {
  fileContextReference,
  imageContextReference,
  previewAnnotationContextId,
} from "../../lib/composerContextRecords";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import {
  getOrCreateComposerDraftPayloads,
  markComposerDraftMounted,
} from "@t3tools/client-runtime/composer-editor/draft-history-cache";
import { isQueuedFileAttachment, isQueuedImageAttachment } from "./queuedMessageEdit";

interface RetainedPreviewAnnotation {
  annotation: PreviewAnnotationPayload;
  image: ComposerImageAttachment | undefined;
}

export interface QueuedAttachmentContextBinding {
  readonly attachment: ChatAttachment;
  readonly contextIds: ReadonlyArray<ComposerContextId>;
}

export interface RetainedAttachmentContextPayloads {
  files: Map<string, ComposerFileAttachment>;
  /** Removed draft images, keyed by that image's chip context id. */
  images: Map<string, ComposerImageAttachment>;
  /** Draft images seen with a chip, so one pasted without a chip is never removed. */
  chippedImageContextIds: Set<string>;
  previewAnnotations: Map<string, RetainedPreviewAnnotation>;
  /** Queued images brought back because their chip reappeared. */
  restoredQueuedImageIds: Set<string>;
}

export interface RetainedContextPayloads extends RetainedAttachmentContextPayloads {
  terminals: Map<string, TerminalContextDraft>;
  reviewComments: Map<string, ReviewCommentContext>;
  threads: Map<string, ThreadContextRecord>;
  environments: Map<string, EnvironmentContextRecord>;
}

function createRetainedContextPayloads(): RetainedContextPayloads {
  return {
    terminals: new Map(),
    reviewComments: new Map(),
    threads: new Map(),
    environments: new Map(),
    files: new Map(),
    images: new Map(),
    chippedImageContextIds: new Set(),
    previewAnnotations: new Map(),
    restoredQueuedImageIds: new Set(),
  };
}

function clearRetainedContextPayloads(payloads: RetainedContextPayloads): void {
  for (const collection of Object.values(payloads)) collection.clear();
}

// Deleted chips keep their payloads until their draft's undo history ends.
export function useRetainedContextPayloads(draftTargetKey: string): RetainedContextPayloads {
  const [ephemeralPayloads] = useState(createRetainedContextPayloads);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears unnamed composer payloads when the composer unmounts
  useEffect(
    () => () => {
      clearRetainedContextPayloads(ephemeralPayloads);
    },
    [ephemeralPayloads],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the shown draft in the shared payload cache, which other windows also fill
  useEffect(
    () => (draftTargetKey.length > 0 ? markComposerDraftMounted(draftTargetKey) : undefined),
    [draftTargetKey],
  );
  if (draftTargetKey.length === 0) {
    return ephemeralPayloads;
  }
  return getOrCreateComposerDraftPayloads(
    draftTargetKey,
    createRetainedContextPayloads,
    clearRetainedContextPayloads,
  );
}

// A draft loaded with a chipped image has no removal history yet, so mark those chips before an edit can delete one.
export function seedChippedImageContextIds(
  retained: RetainedAttachmentContextPayloads,
  images: ReadonlyArray<ComposerImageAttachment>,
  referencedContextIds: ReadonlySet<string>,
): void {
  for (const image of images) {
    const contextId = imageContextReference(image).contextId;
    if (referencedContextIds.has(contextId)) retained.chippedImageContextIds.add(contextId);
  }
}

export function reconcileAttachmentContextReferences(input: {
  referencedContextIds: ReadonlySet<string>;
  files: ReadonlyArray<ComposerFileAttachment>;
  /** Attachments of a queued message being edited, and those removed during the edit. */
  queuedAttachments?: ReadonlyArray<QueuedAttachmentContextBinding>;
  removedQueuedAttachments?: ReadonlyArray<QueuedAttachmentContextBinding>;
  /** The change came from undo or redo. */
  fromHistory?: boolean;
  images: ReadonlyArray<ComposerImageAttachment>;
  previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  retained: RetainedAttachmentContextPayloads;
}): {
  filesToRemove: string[];
  filesToRestore: ComposerFileAttachment[];
  imageIdsToRemove: string[];
  imagesToRestore: ComposerImageAttachment[];
  queuedAttachmentIdsToRemove: string[];
  queuedAttachmentsToRestore: ChatAttachment[];
  annotationIdsToRemove: string[];
  annotationsToRestore: RetainedPreviewAnnotation[];
} {
  const liveFileContextIds = new Set<string>(
    input.files.map((file) => fileContextReference(file).contextId),
  );
  const filesToRemove: string[] = [];
  for (const file of input.files) {
    const contextId = fileContextReference(file).contextId;
    if (input.referencedContextIds.has(contextId)) continue;
    input.retained.files.set(contextId, file);
    filesToRemove.push(file.id);
  }
  const filesToRestore = [...input.referencedContextIds].flatMap((contextId) => {
    if (liveFileContextIds.has(contextId)) return [];
    const file = input.retained.files.get(contextId);
    return file ? [file] : [];
  });

  const isReferenced = (entry: QueuedAttachmentContextBinding) =>
    entry.contextIds.some((contextId) => input.referencedContextIds.has(contextId));
  const restoredImageIds = input.retained.restoredQueuedImageIds;
  const queuedAttachmentIdsToRemove = (input.queuedAttachments ?? []).flatMap((entry) => {
    if (entry.contextIds.length === 0 || isReferenced(entry)) return [];
    if (isQueuedFileAttachment(entry.attachment)) return [entry.attachment.id];
    // Like draft images, a queued image outlives its deleted chip, unless undo or redo
    // takes away a chip whose return had brought the image back.
    const wasRestored = restoredImageIds.delete(entry.attachment.id);
    return wasRestored && input.fromHistory ? [entry.attachment.id] : [];
  });
  const queuedAttachmentsToRestore = (input.removedQueuedAttachments ?? []).flatMap((entry) => {
    if (!isReferenced(entry)) return [];
    if (isQueuedImageAttachment(entry.attachment)) restoredImageIds.add(entry.attachment.id);
    return [entry.attachment];
  });

  const liveImageContextIds = new Set<string>(
    input.images.map((image) => imageContextReference(image).contextId),
  );
  const imageIdsToRemove: string[] = [];
  for (const image of input.images) {
    const contextId = imageContextReference(image).contextId;
    if (input.referencedContextIds.has(contextId)) {
      input.retained.chippedImageContextIds.add(contextId);
      continue;
    }
    // An image pasted into a composer with no text never gets a chip, so it stays.
    if (!input.retained.chippedImageContextIds.has(contextId)) continue;
    input.retained.images.set(contextId, image);
    imageIdsToRemove.push(image.id);
  }
  const imagesToRestore = [...input.referencedContextIds].flatMap((contextId) => {
    if (liveImageContextIds.has(contextId)) return [];
    const image = input.retained.images.get(contextId);
    return image ? [image] : [];
  });

  const imagesById = new Map(input.images.map((image) => [image.id, image]));
  const liveAnnotationContextIds = new Set<string>(
    input.previewAnnotations.map((annotation) => previewAnnotationContextId(annotation.id)),
  );
  const annotationIdsToRemove: string[] = [];
  for (const annotation of input.previewAnnotations) {
    const contextId = previewAnnotationContextId(annotation.id);
    if (input.referencedContextIds.has(contextId)) continue;
    input.retained.previewAnnotations.set(contextId, {
      annotation,
      image: imagesById.get(annotation.id),
    });
    annotationIdsToRemove.push(annotation.id);
  }
  const annotationsToRestore = [...input.referencedContextIds].flatMap((contextId) => {
    if (liveAnnotationContextIds.has(contextId)) return [];
    const retained = input.retained.previewAnnotations.get(contextId);
    return retained ? [retained] : [];
  });

  return {
    filesToRemove,
    filesToRestore,
    imageIdsToRemove,
    imagesToRestore,
    queuedAttachmentIdsToRemove,
    queuedAttachmentsToRestore,
    annotationIdsToRemove,
    annotationsToRestore,
  };
}

// Undo puts back an image that went with its deleted chip. If the composer filled up since, the
// newest images give way so the restored one has a slot and its chip resolves again.
export function imageIdsToEvictForRestore(input: {
  images: ReadonlyArray<ComposerImageAttachment>;
  removedImageIds: ReadonlyArray<string>;
  fileCount: number;
  restoreCount: number;
  limit: number;
}): string[] {
  const removed = new Set(input.removedImageIds);
  const remaining = input.images.filter((image) => !removed.has(image.id));
  let overflow = input.fileCount + remaining.length + input.restoreCount - input.limit;
  const evicted: string[] = [];
  for (let index = remaining.length - 1; index >= 0 && overflow > 0; index -= 1) {
    const candidate = remaining[index];
    if (!candidate) break;
    evicted.push(candidate.id);
    overflow -= 1;
  }
  return evicted;
}
