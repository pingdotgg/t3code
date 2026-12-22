import type {
  ChatAttachment,
  ComposerContextId,
  EnvironmentContextRecord,
  PreviewAnnotationPayload,
  ThreadContextRecord,
} from "@t3tools/contracts";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { ComposerSideEffectStep } from "@t3tools/client-runtime/composer-editor/draft-history";
import { getMessages, msg } from "gt-react";
import { type RefObject, useEffect, useState } from "react";
import { flushSync } from "react-dom";

import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import {
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { releaseAttachmentUpload } from "../../lib/attachmentUploadQueue";
import {
  fileContextReference,
  imageContextReference,
  previewAnnotationContextId,
} from "../../lib/composerContextRecords";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { toastManager } from "../ui/toast";
import { composerImageDedupKey } from "./composerAttachmentFiles";
import {
  getOrCreateComposerDraftPayloads,
  getOrCreateEntry,
  markComposerDraftMounted,
  setComposerDraftImagesUndoable,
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
    queuedAttachmentIdsToRemove,
    queuedAttachmentsToRestore,
    annotationIdsToRemove,
    annotationsToRestore,
  };
}

export interface DraftImageChange {
  readonly removed: ReadonlyArray<ComposerImageAttachment>;
  /** A paste adds each image once its bytes arrive, even after its undo. */
  readonly added: ComposerImageAttachment[];
  readonly index: number;
  undone?: boolean;
}

/** Replays an image change for undo or redo, or refuses it when the attachments no longer fit. */
function replayImageChange(
  target: ComposerThreadTarget,
  change: DraftImageChange,
  undo: boolean,
  reservedAttachments: number,
  restoredAttachments: number,
): boolean {
  const [out, back] = undo ? [change.added, change.removed] : [change.removed, change.added];
  const store = useComposerDraftStore.getState();
  const { undoableImages } = getOrCreateEntry(composerTargetKey(target));
  const current = store.getComposerDraft(target)?.images ?? [];
  const removed = out.filter(({ id }) => current.some((image) => image.id === id));
  // Undoing a discard can put back an image that had left for good.
  for (const image of removed) undoableImages.set(imageContextReference(image).contextId, true);
  const kept = current.filter(({ id }) => !removed.some((image) => image.id === id));
  const findRepeat = (image: ComposerImageAttachment, images: ComposerImageAttachment[]) =>
    images.find((other) => composerImageDedupKey(other) === composerImageDedupKey(image));
  const added: ComposerImageAttachment[] = [];
  for (const image of back) {
    const { contextId } = imageContextReference(image);
    const undoable = Boolean(undoableImages.get(contextId));
    // Without a preview it arrived after its undo, so no repeat was looked for yet.
    const held = undoable && !image.previewUrl ? findRepeat(image, [...kept, ...added]) : undefined;
    undoableImages.set(contextId, held ? imageContextReference(held).contextId : undoable);
    if (undoable && !held) added.push(image);
  }
  const growth = added.length + restoredAttachments - removed.length;
  if (
    (growth > 0 && reservedAttachments + growth > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) ||
    added.some((image) => findRepeat(image, kept))
  ) {
    void getMessages().then((m) =>
      toastManager.add({
        type: "error",
        title: m(
          msg("The draft rejected this attachment (duplicate or attachment limit reached)."),
        ),
      }),
    );
    return false;
  }
  for (const { id } of removed) {
    releaseAttachmentUpload(id);
    if (!added.some((image) => image.id === id)) store.removeImage(target, id);
  }
  const missing = added.filter(({ id, file }) => !store.replaceImageFile(target, id, file));
  store.addImages(
    target,
    missing.map((image) => ({ ...image, previewUrl: URL.createObjectURL(image.file) })),
    { index: change.index },
  );
  change.undone = undo;
  return true;
}

export function recordImageChangeStep(
  editorRef: RefObject<ComposerPromptEditorHandle | null>,
  target: ComposerThreadTarget,
  change: DraftImageChange,
  joinLastStep: boolean,
): void {
  // Chips can reach the editor as a controlled rewrite; commit it so the images can join it.
  flushSync(() => {});
  editorRef.current?.recordSideEffect(
    new ComposerSideEffectStep(
      (...slots) => replayImageChange(target, change, false, ...slots),
      (...slots) => replayImageChange(target, change, true, ...slots),
    ),
    joinLastStep,
  );
}

/** Makes the draft's image changes since `before`, and any chips they moved, one undo step. */
export function recordDraftImageChange(
  editorRef: RefObject<ComposerPromptEditorHandle | null>,
  target: ComposerThreadTarget,
  before: ComposerThreadDraftState | null,
): boolean {
  const after = useComposerDraftStore.getState().getComposerDraft(target);
  const imagesBefore = before?.images ?? [];
  const imagesAfter = after?.images ?? [];
  const removed = imagesBefore.filter((image) => !imagesAfter.includes(image));
  const added = imagesAfter.filter((image) => !imagesBefore.includes(image));
  const first = removed[0] ?? added[0];
  if (!first) return false;
  const index = (removed.length > 0 ? imagesBefore : imagesAfter).indexOf(first);
  getOrCreateEntry(composerTargetKey(target));
  setComposerDraftImagesUndoable(composerTargetKey(target), [...removed, ...added], true);
  const chipsMoved = (before?.prompt ?? "") !== (after?.prompt ?? "");
  recordImageChangeStep(editorRef, target, { removed, added, index }, chipsMoved);
  return true;
}
