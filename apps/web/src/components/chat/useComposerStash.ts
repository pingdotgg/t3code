import { msg, plural, part } from "gt-react";
import { m } from "~/i18n/messages";
import type { ChatComposerProps } from "./ChatComposer";
import {
  type ComposerContextRecord,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type PreviewAnnotationPayload,
  type ThreadContextRecord,
} from "@t3tools/contracts";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type PersistedComposerFileAttachment,
  type PersistedComposerImageAttachment,
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  composerTargetKey,
  countComposerAttachmentsIncludingStored,
  flushComposerDraftPersistence,
  hydrateImagesFromPersisted,
  isComposerDraftStorageDurable,
  sameComposerFileIdentity,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import {
  MAX_STASH_ENTRIES,
  type PromptStashEntry,
  partitionStashAttachments,
  usePromptStashStore,
} from "../../promptStashStore";
import type { PendingUserInputProgress } from "../../pendingUserInput";
import { type PendingUserInput } from "../../session-logic";
import { type ReviewCommentContext } from "../../reviewCommentContext";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import { collectComposerPromptInlineTokens } from "../../composer-editor-mentions";
import { compressImageForStash } from "../../lib/imageCompression";
import {
  formatInlineContextReference,
  removeInlineContextReference,
} from "~/lib/composerContextReferences";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isContextMenuOpen } from "../../contextMenuFallback";
import { pendingDraftWork } from "./pendingDraftWork";
import { countPreparingComposerImages } from "./preparingComposerImages";
import {
  isResponseContextRecord,
  previewAnnotationContextRecord,
  reviewCommentContextRecord,
  terminalContextRecord,
} from "~/lib/composerContextRecords";
import { randomUUID } from "~/lib/utils";
import {
  readAttachmentUpload,
  releaseAttachmentUpload,
  releasePersistedAttachmentUpload,
  verifyStashedAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { remainingComposerAttachmentSlots } from "./composerThreadImport";
import { composerImageDedupKey } from "./composerAttachmentFiles";
import {
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { resizeSnapShotSource } from "../../lib/snapShotSource";
import { registerCommands } from "../../shortcuts/dispatcher";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { toastManager } from "../ui/toast";
import type { useComposerTriggerState } from "./useComposerTriggerState";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  use,
  useEffect,
  useRef,
  useState,
} from "react";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { isInsideRestingComposerControlScope } from "./composerEventScope";
import { isEditableFocused } from "../../lib/editableFocus";
import { isSideChatCommandTarget, isSideChatShortcutTarget } from "./useChatShortcuts";
import { useStableCallback } from "../../hooks/useStableCallback";

const OPEN_MODAL_DIALOG_SELECTOR =
  ':is([data-slot="dialog-popup"], [data-slot="alert-dialog-popup"], [data-slot="command-dialog-popup"], [data-slot="sidebar"][data-mobile="true"]):is([data-open],[data-ending-style])';
const OPEN_SHEET_SELECTOR = '[data-slot="sheet-popup"]:is([data-open],[data-ending-style])';

export interface QueuedMessageStashMove {
  readonly unstash: () => void;
  readonly clearComposer: () => void;
}

/**
 * The prompt stash: saving the draft aside, restoring or deleting an entry, the badge pulse,
 * and the stash shortcut. Its state lives here so the composer body only wires it up.
 */
export function useComposerStash(input: {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly promptRef: ChatComposerProps["promptRef"];
  readonly readAttachmentDraft: () => Pick<ComposerThreadDraftState, "images" | "files">;
  readonly readTerminalContexts: () => ComposerThreadDraftState["terminalContexts"];
  readonly routeThreadRef: ChatComposerProps["routeThreadRef"];
  readonly projectSelectionRequired: boolean;
  readonly pendingUserInputs: ReadonlyArray<PendingUserInput>;
  readonly activePendingProgress: PendingUserInputProgress | null;
  readonly prompt: string;
  readonly composerMenuOpen: boolean;
  readonly isComposerCollapsedMobile: boolean;
  readonly composerPreviewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly composerReviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly composerThreadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly attachmentTargetKey: string;
  readonly isComposerDraftTargetOpen: (targetKey: string) => boolean;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly isRevertingCheckpoint: () => boolean;
  readonly pendingThreadImportsRef: RefObject<Map<string, number>>;
  readonly setComposerCursor: Dispatch<SetStateAction<number>>;
  readonly setComposerTrigger: ReturnType<typeof useComposerTriggerState>["setTrigger"];
  readonly importContextRecords: (
    records: ReadonlyArray<ComposerContextRecord>,
    sourceEnvironmentId: EnvironmentId | null,
    threadDraftTarget?: ChatComposerProps["composerDraftTarget"],
  ) => ReadonlyMap<string, string>;
  readonly expandMobileComposer: () => void;
  /** Set while the composer edits a queued message: stashing moves that message to the stash. */
  readonly editingQueuedMessage?: {
    /** False when the queued message has attachments or context records the stash cannot hold. */
    readonly canMoveToStash: boolean;
    /**
     * Called once the entry is written: removes the queued message, then calls `clearComposer`,
     * or `unstash` when the message stays queued. False when the message stays queued.
     */
    readonly onMovedToStash: (move: QueuedMessageStashMove) => Promise<boolean>;
  } | null;
}) {
  const {
    environmentId,
    composerDraftTarget,
    promptRef,
    readAttachmentDraft,
    readTerminalContexts,
    routeThreadRef,
    projectSelectionRequired,
    pendingUserInputs,
    activePendingProgress,
    prompt,
    composerMenuOpen,
    isComposerCollapsedMobile,
    composerPreviewAnnotations,
    composerReviewComments,
    composerThreadContexts,
    attachmentTargetKey,
    isComposerDraftTargetOpen,
    composerEditorRef,
    isRevertingCheckpoint,
    pendingThreadImportsRef,
    setComposerCursor,
    setComposerTrigger,
    importContextRecords,
    expandMobileComposer,
    editingQueuedMessage,
  } = input;
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const setComposerDraftReplyTo = useComposerDraftStore((store) => store.setReplyTo);
  const addComposerDraftImages = useComposerDraftStore((store) => store.addImages);
  const addComposerDraftFiles = useComposerDraftStore((store) => store.addFiles);
  const removeComposerDraftPreviewAnnotation = useComposerDraftStore(
    (store) => store.removePreviewAnnotation,
  );
  const removeComposerDraftReviewComment = useComposerDraftStore(
    (store) => store.removeReviewComment,
  );
  const clearComposerDraftTerminalContexts = useComposerDraftStore(
    (store) => store.clearTerminalContexts,
  );
  const clearComposerDraftPromptAndImages = useComposerDraftStore(
    (store) => store.clearComposerPromptAndImages,
  );
  const setComposerDraftThreadContexts = useComposerDraftStore((store) => store.setThreadContexts);
  const setComposerDraftEnvironmentContexts = useComposerDraftStore(
    (store) => store.setEnvironmentContexts,
  );
  const [isStashMenuOpen, setIsStashMenuOpen] = useState(false);
  // Each stash bumps the key; the badge replays its one-shot pulse animation per key.
  const [stashPulseKey, setStashPulseKey] = useState(0);
  const stashInFlightRef = useRef<Set<string>>(new Set());

  const stashQueue = usePromptStashStore((state) => state.entries);
  const stashEntryToQueue = usePromptStashStore((state) => state.stashEntry);
  const peekStashEntry = usePromptStashStore((state) => state.peekEntry);
  const takeStashEntry = usePromptStashStore((state) => state.takeEntry);
  const finalizeStashEntryImages = usePromptStashStore((state) => state.finalizeEntryImages);

  const pulseStashBadge = () => {
    setStashPulseKey((key) => key + 1);
  };

  // Stable, so the check after the verify await sees a question that opened during it.
  const refuseRestoreDuringQuestion = useStableCallback((menuEntry: PromptStashEntry) => {
    if (pendingUserInputs.length === 0 && activePendingProgress === null) return false;
    const restoreAfterQuestion = m(
      msg("Restore this prompt after the agent's question is answered."),
    );
    if (menuEntry.records?.some((record) => record.kind === "environment")) {
      toastManager.add({
        type: "error",
        title: m(msg("Stashed machines can't go in an answer")),
        description: restoreAfterQuestion,
      });
    } else {
      toastManager.add({
        type: "error",
        title: restoreAfterQuestion,
      });
    }
    return true;
  });

  const restoreStashEntry = async (menuEntry: PromptStashEntry) => {
    const filesToVerify = menuEntry.files ?? [];
    if (filesToVerify.some((file) => file.environmentId !== environmentId)) {
      toastManager.add({
        type: "error",
        title: m(msg("Stashed files belong to another environment")),
        description: m(msg("Restore this prompt in the environment that received its files.")),
      });
      return;
    }
    if (refuseRestoreDuringQuestion(menuEntry)) return;
    // Taking the entry now would leave its images nowhere to land once they finish saving.
    const savingImages = usePromptStashStore
      .getState()
      .entries.find((candidate) => candidate.id === menuEntry.id)?.pendingImageCount;
    if (savingImages) {
      toastManager.add({
        type: "info",
        title: m(msg("Restore this prompt once its images are saved.")),
      });
      return;
    }
    setIsStashMenuOpen(false);

    // An expired upload restores as a needs-reattach row instead of a reference
    // the next send would fail to verify. Verify BEFORE taking: the take
    // removes the entry from durable storage, and a tab closed during this
    // await must still find it there after reload.
    const verifications = await Promise.all(
      filesToVerify.map((file) =>
        verifyStashedAttachmentUpload({ environmentId, attachmentId: file.attachmentId }),
      ),
    );
    const expiredAttachmentIds = new Set(
      filesToVerify
        .filter((_, index) => verifications[index]?.status === "missing")
        .map((file) => file.attachmentId),
    );

    // A thread switch during the verify await would mix the new thread's
    // prompt with this invocation's captured target. Nothing was taken yet,
    // so abort and leave the entry restorable where the user now is.
    if (
      isRevertingCheckpoint() ||
      !isComposerDraftTargetOpen(composerTargetKey(composerDraftTarget)) ||
      refuseRestoreDuringQuestion(menuEntry)
    ) {
      return;
    }

    const entry = peekStashEntry(menuEntry.id);
    if (!entry) return;
    if (entry.pendingImageCount) {
      toastManager.add({
        type: "info",
        title: m(msg("Restore this prompt once its images are saved.")),
      });
      return;
    }

    const stashedFiles = entry.files ?? [];
    const hasAttachments = stashedFiles.length > 0 || entry.attachments.length > 0;
    const storedAttachmentCountBeforeRestore = hasAttachments
      ? countComposerAttachmentsIncludingStored([composerDraftTarget])
      : 0;
    if (storedAttachmentCountBeforeRestore === null) {
      toastManager.add({
        type: "error",
        title: m(msg("Browser storage is unavailable, so the change was not kept.")),
        description: m(
          msg(
            "Local storage is unavailable or full. Try again after freeing space or allowing storage.",
          ),
        ),
      });
      return;
    }

    const storeBeforeRestore = useComposerDraftStore.getState();
    const resolvedDraftKey =
      typeof composerDraftTarget === "string"
        ? storeBeforeRestore.promotedDraftRedirects[composerDraftTarget]
          ? composerTargetKey(storeBeforeRestore.promotedDraftRedirects[composerDraftTarget])
          : composerDraftTarget
        : composerTargetKey(composerDraftTarget);
    const draftBeforeRestore = storeBeforeRestore.draftsByThreadKey[resolvedDraftKey];
    const promptBeforeRestore = promptRef.current;
    let filesPersistedDirectly = false;
    const rollbackDraftOnStorageError = () => {
      promptRef.current = promptBeforeRestore;
      useComposerDraftStore.setState((state) => {
        const nextDrafts = { ...state.draftsByThreadKey };
        if (draftBeforeRestore === undefined) {
          delete nextDrafts[resolvedDraftKey];
        } else {
          nextDrafts[resolvedDraftKey] = draftBeforeRestore;
        }
        return { draftsByThreadKey: nextDrafts };
      });
      if (filesPersistedDirectly) {
        flushComposerDraftPersistence();
      }
      toastManager.add({
        type: "error",
        title: m(msg("Browser storage is unavailable, so the change was not kept.")),
        description: m(
          msg(
            "Local storage is unavailable or full. Try again after freeing space or allowing storage.",
          ),
        ),
      });
    };

    const rewrittenContextIds = entry.records
      ? importContextRecords(entry.records, null, composerDraftTarget)
      : new Map<string, string>();
    // A reply only makes sense in the thread that holds the response, and one already pending wins.
    const stashedReply = entry.records?.find(isResponseContextRecord);
    if (
      stashedReply &&
      !getComposerDraft(composerDraftTarget)?.replyTo &&
      typeof composerDraftTarget !== "string" &&
      stashedReply.citation.threadId === composerDraftTarget.threadId &&
      stashedReply.citation.environmentId === composerDraftTarget.environmentId
    ) {
      setComposerDraftReplyTo(composerDraftTarget, stashedReply);
    }
    const restoredPrompt = replaceComposerContextReferences(entry.prompt, (reference) => {
      const contextId = rewrittenContextIds.get(reference.contextId);
      return contextId
        ? formatInlineContextReference({
            ...reference,
            contextId,
            kind: reference.kind === "element" ? "preview-annotation" : reference.kind,
          })
        : reference.source;
    });
    const currentPrompt = promptRef.current;
    const nextPrompt =
      restoredPrompt.length === 0
        ? currentPrompt
        : currentPrompt.trim().length
          ? `${currentPrompt.replace(/\s+$/, "")}\n\n${restoredPrompt}`
          : restoredPrompt;
    let promptChanged = nextPrompt !== currentPrompt;
    if (promptChanged) {
      promptRef.current = nextPrompt;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    }

    const uploadsToRelease: Array<{ readonly id: string; readonly attachmentId: string }> = [];
    let unrestoredFileNames: string[] = [];
    const expiredFileNames: string[] = [];
    if (stashedFiles.length > 0) {
      // The composer's attachment refs lag a render behind the store, so an
      // overlapping restore would plan against files the store already holds.
      const draftNow = getComposerDraft(composerDraftTarget);
      const composerFilesNow = draftNow?.files ?? [];
      const existingFileIds = new Set(composerFilesNow.map((file) => file.id));
      const retainedUploadIds = new Set(
        composerFilesNow.flatMap((file) =>
          file.uploadedAttachmentId ? [file.uploadedAttachmentId] : [],
        ),
      );
      const liveFiles: ComposerFileAttachment[] = [...composerFilesNow];
      const reattachMarkers = composerFilesNow.filter(composerFileNeedsReattach);
      const restoredMarkerIds = new Set<string>();
      const duplicateFiles: PersistedComposerFileAttachment[] = [];
      const markerReplacements: ComposerFileAttachment[] = [];
      const appendedFiles: ComposerFileAttachment[] = [];
      const unrestoredFileIds: string[] = [];
      for (const file of stashedFiles) {
        const expired = expiredAttachmentIds.has(file.attachmentId);
        const restored: ComposerFileAttachment = {
          type: "file",
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          file: null,
          ...(file.source ? { source: file.source } : {}),
          ...(expired
            ? {}
            : { uploadedAttachmentId: file.attachmentId, uploadEnvironmentId: environmentId }),
        };
        if (existingFileIds.has(file.id)) {
          if (!expired && !retainedUploadIds.has(file.attachmentId)) {
            duplicateFiles.push(file);
          }
          continue;
        }
        if (liveFiles.some((candidate) => sameComposerFileIdentity(candidate, restored))) {
          if (!expired && !retainedUploadIds.has(file.attachmentId)) {
            duplicateFiles.push(file);
          }
          unrestoredFileIds.push(file.id);
          continue;
        }
        const reattachMarker = reattachMarkers.find(
          (marker) =>
            !restoredMarkerIds.has(marker.id) && composerFileMatchesReattachMarker(marker, file),
        );
        if (reattachMarker) {
          restoredMarkerIds.add(reattachMarker.id);
          if (expired) {
            expiredFileNames.push(file.name);
            unrestoredFileIds.push(file.id);
          } else {
            existingFileIds.add(file.id);
            retainedUploadIds.add(file.attachmentId);
            markerReplacements.push(restored);
            const markerIndex = liveFiles.indexOf(reattachMarker);
            if (markerIndex !== -1) liveFiles[markerIndex] = restored;
          }
          continue;
        }
        existingFileIds.add(file.id);
        liveFiles.push(restored);
        if (expired) {
          expiredFileNames.push(file.name);
        } else {
          retainedUploadIds.add(file.attachmentId);
        }
        appendedFiles.push(restored);
      }
      const existingCount = Math.max(
        (draftNow?.images.length ?? 0) + composerFilesNow.length,
        storedAttachmentCountBeforeRestore,
      );
      const capacity = remainingComposerAttachmentSlots(
        existingCount + countPreparingComposerImages(attachmentTargetKey),
        pendingThreadImportsRef.current.get(composerTargetKey(composerDraftTarget)) ?? 0,
      );
      const filesToAppend = appendedFiles.slice(0, capacity);
      const skippedFiles = appendedFiles.slice(capacity);
      unrestoredFileNames = skippedFiles.map((file) => file.name);
      // A chip for a file that did not come back would stay in the prompt as an unresolved chip.
      let chipFreePrompt = promptRef.current;
      for (const id of [...unrestoredFileIds, ...skippedFiles.map((file) => file.id)]) {
        chipFreePrompt = removeInlineContextReference(
          chipFreePrompt,
          toKindScopedComposerContextId("file", id),
        ).prompt;
      }
      if (chipFreePrompt !== promptRef.current) {
        promptRef.current = chipFreePrompt;
        setComposerDraftPrompt(composerDraftTarget, chipFreePrompt);
        promptChanged = true;
      }
      for (const file of duplicateFiles) {
        uploadsToRelease.push({ id: file.id, attachmentId: file.attachmentId });
      }
      for (const file of skippedFiles) {
        if (file.uploadedAttachmentId) {
          uploadsToRelease.push({ id: file.id, attachmentId: file.uploadedAttachmentId });
        }
      }
      const restoredFiles = [...markerReplacements, ...filesToAppend];
      if (restoredFiles.length > 0) {
        const reservedFiles =
          countPreparingComposerImages(attachmentTargetKey) +
          (pendingThreadImportsRef.current.get(composerTargetKey(composerDraftTarget)) ?? 0);
        const rejectedFiles: ComposerFileAttachment[] = [];
        const fileStorageRejected: ComposerFileAttachment[] = [];
        const { committedIds } = addComposerDraftFiles(composerDraftTarget, restoredFiles, {
          appendReference: true,
          reservedAttachments: reservedFiles,
          failClosedOnStorageError: true,
          onCapacityExceeded: (file) => rejectedFiles.push(file),
          onStorageError: (file) => fileStorageRejected.push(file),
        });
        if (fileStorageRejected.length > 0) {
          rollbackDraftOnStorageError();
          return;
        }
        if (committedIds.length > 0) {
          filesPersistedDirectly = true;
        }
        if (rejectedFiles.length > 0) {
          skippedFiles.push(...rejectedFiles);
          unrestoredFileNames = skippedFiles.map((file) => file.name);
          for (const file of rejectedFiles) {
            if (file.uploadedAttachmentId) {
              uploadsToRelease.push({ id: file.id, attachmentId: file.uploadedAttachmentId });
            }
          }
        }
        let restoredFilePrompt = getComposerDraft(composerDraftTarget)?.prompt;
        if (restoredFilePrompt !== undefined && rejectedFiles.length > 0) {
          let strippedPrompt = restoredFilePrompt;
          for (const file of rejectedFiles) {
            strippedPrompt = removeInlineContextReference(
              strippedPrompt,
              toKindScopedComposerContextId("file", file.id),
            ).prompt;
          }
          if (strippedPrompt !== restoredFilePrompt) {
            setComposerDraftPrompt(composerDraftTarget, strippedPrompt);
            restoredFilePrompt = strippedPrompt;
          }
        }
        if (restoredFilePrompt !== undefined && restoredFilePrompt !== promptRef.current) {
          promptRef.current = restoredFilePrompt;
          promptChanged = true;
        }
      }
    }

    let unrestoredImageNames: string[] = [];
    if (entry.attachments.length > 0) {
      const storedCountForImages = countComposerAttachmentsIncludingStored([composerDraftTarget]);
      if (storedCountForImages === null) {
        rollbackDraftOnStorageError();
        return;
      }
      // The store, not the composer's refs: a paste that just finished is already in the store
      // and no longer counted as preparing, and files restored above are already in it too.
      const attachmentDraft = getComposerDraft(composerDraftTarget) ?? { images: [], files: [] };
      const existingIds = new Set(attachmentDraft.images.map((image) => image.id));
      // Filter on the draft store's dedupe key, against the draft and earlier stashed images
      // alike. Counting a duplicate against capacity would burn a slot the store then refuses
      // to fill, pushing a genuinely unique image into the overflow list for nothing.
      const existingDedupKeys = new Set(attachmentDraft.images.map(composerImageDedupKey));
      const existingCount = Math.max(
        attachmentDraft.images.length + attachmentDraft.files.length,
        storedCountForImages,
      );
      const capacity = remainingComposerAttachmentSlots(
        existingCount + countPreparingComposerImages(attachmentTargetKey),
        pendingThreadImportsRef.current.get(composerTargetKey(composerDraftTarget)) ?? 0,
      );
      const pending = hydrateImagesFromPersisted(entry.attachments).filter((image) => {
        const key = composerImageDedupKey(image);
        if (existingIds.has(image.id) || existingDedupKeys.has(key)) return false;
        existingDedupKeys.add(key);
        return true;
      });
      const skippedImages = pending.slice(capacity);
      const restoredImages = pending.slice(0, capacity);
      if (restoredImages.length > 0) {
        const reservedImages =
          countPreparingComposerImages(attachmentTargetKey) +
          (pendingThreadImportsRef.current.get(composerTargetKey(composerDraftTarget)) ?? 0);
        const imageStorageRejected: ComposerImageAttachment[] = [];
        const acceptedImageIds = addComposerDraftImages(composerDraftTarget, restoredImages, {
          reservedAttachments: reservedImages,
          failClosedOnStorageError: true,
          onCapacityExceeded: (image) => skippedImages.push(image),
          onStorageError: (image) => imageStorageRejected.push(image),
        });
        if (imageStorageRejected.length > 0) {
          rollbackDraftOnStorageError();
          return;
        }
        const acceptedImageIdSet = new Set(acceptedImageIds);
        const acceptedRestoredImages = restoredImages.filter((image) =>
          acceptedImageIdSet.has(image.id),
        );
        if (acceptedRestoredImages.length > 0 && isComposerDraftStorageDurable()) {
          const persistedForAccepted = entry.attachments.filter((attachment) =>
            acceptedImageIdSet.has(attachment.id),
          );
          const persistStatus = await useComposerDraftStore
            .getState()
            .appendPersistedAttachments(
              composerDraftTarget,
              acceptedRestoredImages,
              persistedForAccepted,
              {
                reservedAttachments: reservedImages,
                removeOnCapacityExceeded: true,
              },
            );
          if (persistStatus === "storage") {
            rollbackDraftOnStorageError();
            return;
          }
          if (persistStatus === "limit") {
            const remainingIds = new Set(
              (getComposerDraft(composerDraftTarget)?.images ?? []).map((image) => image.id),
            );
            for (const image of acceptedRestoredImages) {
              if (!remainingIds.has(image.id)) {
                skippedImages.push(image);
              }
            }
          }
        }
      }
      unrestoredImageNames = skippedImages.map((image) => image.name);
      // A chip for an image that did not come back (over capacity, a duplicate, or
      // unreadable) would stay in the prompt as an unresolved chip.
      const draftImageIds = new Set(
        (getComposerDraft(composerDraftTarget)?.images ?? []).map((image) => image.id),
      );
      let chipFreePrompt = promptRef.current;
      for (const attachment of entry.attachments) {
        if (draftImageIds.has(attachment.id)) continue;
        chipFreePrompt = removeInlineContextReference(
          chipFreePrompt,
          toKindScopedComposerContextId("image", attachment.id),
        ).prompt;
      }
      if (chipFreePrompt !== promptRef.current) {
        promptRef.current = chipFreePrompt;
        setComposerDraftPrompt(composerDraftTarget, chipFreePrompt);
        promptChanged = true;
      }
    }

    const { entry: taken, durable } = takeStashEntry(entry.id);
    if (!durable) {
      toastManager.add({
        type: "warning",
        title: m(msg("Restored prompt may reappear in the stash")),
        description: m(
          msg(
            "Browser storage rejected the update, so this entry could still be there after a reload.",
          ),
        ),
        data: { hideCopyButton: true },
      });
    } else if (taken) {
      for (const upload of uploadsToRelease) {
        releasePersistedAttachmentUpload({
          id: upload.id,
          environmentId,
          attachmentId: upload.attachmentId,
        });
      }
    }

    const missingImageReasons: string[] = [];
    if (entry.droppedImageNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: entry.droppedImageNames.join(", ") }} exceeded the stash size limit when this prompt was saved.`,
        ),
      );
    }
    if (entry.unreadableImageNames && entry.unreadableImageNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: entry.unreadableImageNames.join(", ") }} could not be read when this prompt was saved.`,
        ),
      );
    }
    if (unrestoredImageNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: unrestoredImageNames.join(", ") }} could not be restored: the composer is at its ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}-attachment limit.`,
        ),
      );
    }
    if (unrestoredFileNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: unrestoredFileNames.join(", ") }} could not be restored: the composer is at its ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}-attachment limit.`,
        ),
      );
    }
    if (expiredFileNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: expiredFileNames.join(", ") }}: stashed files are kept for 24 hours and this upload expired. Attach the file again.`,
        ),
      );
    }
    if (missingImageReasons.length > 0) {
      toastManager.add({
        type: "warning",
        title: m(msg("Some attachments were not restored")),
        description: missingImageReasons.join(" "),
      });
    }

    if (promptChanged) {
      setComposerCursor(
        collapseExpandedComposerCursor(promptRef.current, promptRef.current.length),
      );
      setComposerTrigger(null);
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAtEnd();
      });
    }
  };
  const restoreStashEntryStable = useStableCallback(restoreStashEntry);

  const deleteStashEntry = (entry: PromptStashEntry) => {
    const { entry: removed, durable } = takeStashEntry(entry.id);
    if (!stashQueue.some((candidate) => candidate.id !== entry.id)) {
      setIsStashMenuOpen(false);
    }
    if (durable && removed) {
      for (const file of removed.files ?? []) {
        releasePersistedAttachmentUpload({
          id: file.id,
          environmentId: file.environmentId,
          attachmentId: file.attachmentId,
        });
      }
    }
    if (!durable) {
      toastManager.add({
        type: "warning",
        title: m(msg("Stash entry may come back")),
        description: m(
          msg("Browser storage rejected the delete, so this prompt could reappear after a reload."),
        ),
        data: { hideCopyButton: true },
      });
    }
  };
  const deleteStashEntryStable = useStableCallback(deleteStashEntry);

  const stashCurrentPrompt = async () => {
    // Stashing clears the draft. A pasted attachment still downloading would then land in the
    // emptied composer instead of travelling with the entry it belongs to.
    if (pendingDraftWork.has(attachmentTargetKey)) {
      toastManager.add({
        type: "info",
        title: m(msg("Still bringing attached context into this message.")),
        description: m(msg("Stash again once its chip resolves.")),
      });
      return;
    }
    const replyTo = getComposerDraft(composerDraftTarget)?.replyTo;
    // Leading whitespace can be code indentation, so only trailing whitespace is dropped.
    const trimmedPrompt = promptRef.current.trimEnd();
    // A trailing chip only parses with whitespace after it, so keep one space to restore it.
    const endsWithChip =
      collectComposerPromptInlineTokens(promptRef.current).at(-1)?.end ===
      promptRef.current.trimEnd().length;
    const prompt = endsWithChip ? `${trimmedPrompt} ` : trimmedPrompt;
    const attachmentDraft = readAttachmentDraft();
    const images = [...attachmentDraft.images];
    const files = [...attachmentDraft.files];
    const stashedRecords: ComposerContextRecord[] = [
      ...(replyTo ? [replyTo] : []),
      ...composerThreadContexts,
      ...(getComposerDraft(composerDraftTarget)?.environmentContexts ?? []),
      ...readTerminalContexts().map(terminalContextRecord),
      ...composerReviewComments.map(reviewCommentContextRecord),
      ...composerPreviewAnnotations.map((annotation) =>
        previewAnnotationContextRecord(annotation, {
          screenshotContextId: images.some((image) => image.id === annotation.id)
            ? annotation.id
            : undefined,
        }),
      ),
    ];
    // The snapshot only holds compressed images; a still-compressing one would land in the
    // emptied composer instead of travelling with this entry.
    if (countPreparingComposerImages(attachmentTargetKey) > 0) {
      toastManager.add({
        type: "info",
        title: m(msg("Still compressing a pasted image.")),
        description: m(msg("Stash again once it finishes compressing.")),
      });
      return;
    }
    if (prompt.length === 0 && images.length === 0 && files.length === 0) {
      const entries = usePromptStashStore.getState().entries;
      const entry = entries.length === 1 ? entries[0] : undefined;
      if (entry && !entry.pendingImageCount) {
        await restoreStashEntry(entry);
      } else {
        setIsStashMenuOpen((open) => !open);
      }
      return;
    }
    if (
      files.some((file) => {
        const upload = readAttachmentUpload(file.id);
        return upload?.status === "failed" && upload.environmentId === environmentId;
      })
    ) {
      toastManager.add({
        type: "error",
        title: m(msg("Retry or remove failed file uploads before stashing this prompt")),
      });
      return;
    }
    const stashedFiles: PersistedComposerFileAttachment[] = [];
    for (const file of files) {
      if (composerFileNeedsReattach(file)) {
        toastManager.add({
          type: "error",
          title: m(msg("Attach dropped files again or remove them before stashing")),
        });
        return;
      }
      const upload = readAttachmentUpload(file.id);
      if (upload?.status !== "ready" || upload.environmentId !== environmentId) {
        toastManager.add({
          type: "error",
          title: m(msg("Wait for file uploads before stashing this prompt")),
        });
        return;
      }
      stashedFiles.push({
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        attachmentId: upload.attachmentId,
        environmentId,
        ...(file.source ? { source: file.source } : {}),
      });
    }
    // Deduplicate the snapshot while encoding, not all stashes: new drafts or
    // thread switches must still be able to create their own entries.
    const attachmentKey = images
      .map((image) => `image:${image.id}`)
      .concat(files.map((file) => `file:${file.id}`))
      .join(",");
    const snapshotKey = [String(composerDraftTarget), prompt, attachmentKey].join("\n");
    if (stashInFlightRef.current.has(snapshotKey)) return;
    stashInFlightRef.current.add(snapshotKey);

    const stashTarget = composerDraftTarget;
    const movedQueuedMessage = editingQueuedMessage ?? null;
    const entryId = randomUUID();
    const stashAndEncode = async () => {
      // Ordering matters in both directions: writing before clearing means a
      // crash or closed tab mid-encode still leaves the prompt recoverable,
      // while clearing before the async image work means edits typed during
      // encoding are not wiped.
      const { full, written, durable } = stashEntryToQueue({
        id: entryId,
        createdAt: new Date().toISOString(),
        prompt,
        attachments: [],
        ...(stashedFiles.length > 0 ? { files: stashedFiles } : {}),
        droppedImageNames: [],
        unreadableImageNames: [],
        pendingImageCount: images.length,
        ...(stashedRecords.length > 0 ? { records: stashedRecords } : {}),
      });

      // A full or rejected write kept nothing, so leave the composer untouched.
      if (full) {
        toastManager.add({
          type: "warning",
          title: m(msg("Stash is full")),
          description: m(
            msg`The stash holds ${{ max: MAX_STASH_ENTRIES }} prompts. Restore or delete one to make room; the composer was left as-is.`,
          ),
          data: { hideCopyButton: true },
        });
        return;
      }
      if (!written) {
        toastManager.add({
          type: "error",
          title: m(msg("Could not stash this prompt")),
          description: m(
            msg(
              "Browser storage rejected the write, so the composer was left as-is. Free up site data and try again.",
            ),
          ),
          data: { hideCopyButton: true },
        });
        return;
      }
      if (!durable) {
        toastManager.add({
          type: "warning",
          title: m(msg("Stashed prompt will not survive a reload")),
          description: m(
            msg(
              "Browser storage is unavailable, so this stash is kept in memory only for this session.",
            ),
          ),
          data: { hideCopyButton: true },
        });
      }

      // A queued edit's cancel can settle after the user switched threads; the live refs then
      // belong to the thread on screen.
      const clearComposer = () => {
        const targetOpen = isComposerDraftTargetOpen(composerTargetKey(stashTarget));
        if (targetOpen) promptRef.current = "";
        clearComposerDraftPromptAndImages(stashTarget);
        clearComposerDraftTerminalContexts(stashTarget);
        setComposerDraftThreadContexts(stashTarget, []);
        setComposerDraftEnvironmentContexts(stashTarget, []);
        setComposerDraftReplyTo(stashTarget, null);
        for (const comment of composerReviewComments) {
          removeComposerDraftReviewComment(stashTarget, comment.id);
        }
        for (const annotation of composerPreviewAnnotations) {
          releaseAttachmentUpload(annotation.id);
          removeComposerDraftPreviewAnnotation(stashTarget, annotation.id);
        }
        setComposerDraftPrompt(stashTarget, "");
        for (const image of images) {
          releaseAttachmentUpload(image.id);
        }
        if (targetOpen) {
          setComposerCursor(0);
          setComposerTrigger(null);
        }
      };
      if (movedQueuedMessage) {
        // Written before the cancel so a failed write leaves the message queued; a refused
        // cancel takes the entry back out.
        const moved = await movedQueuedMessage.onMovedToStash({
          unstash: () => takeStashEntry(entryId),
          clearComposer,
        });
        if (!moved) return;
      } else {
        clearComposer();
      }
      pulseStashBadge();

      // Images are re-encoded for the stash rather than stored verbatim: the
      // composer allows up to 10MB per image, but localStorage gives the whole
      // origin ~5MB.
      const candidateAttachments: PersistedComposerImageAttachment[] = [];
      const oversizedImageNames: string[] = [];
      const unreadableImageNames: string[] = [];
      for (const image of images) {
        const result = await compressImageForStash(image.file);
        if (!result.ok) {
          (result.reason === "too-large" ? oversizedImageNames : unreadableImageNames).push(
            image.name,
          );
          continue;
        }
        candidateAttachments.push({
          id: image.id,
          name: image.name,
          mimeType: result.image.mimeType,
          sizeBytes: result.image.sizeBytes,
          dataUrl: result.image.dataUrl,
          ...(image.source
            ? { source: resizeSnapShotSource(image.source, result.image.imageSize) }
            : {}),
        });
      }
      const { kept, droppedNames } = partitionStashAttachments(candidateAttachments);

      const { attached, durable: imagesDurable } = finalizeStashEntryImages(entryId, {
        attachments: kept,
        droppedImageNames: [...oversizedImageNames, ...droppedNames],
        unreadableImageNames,
      });
      if (attached) {
        if (!imagesDurable && durable && images.length > 0) {
          toastManager.add({
            type: "warning",
            title: m(msg("Stashed images were not saved")),
            description: m(
              msg(
                "The prompt was stashed, but browser storage rejected its images. They will be missing if you reload.",
              ),
            ),
            data: { hideCopyButton: true },
          });
        }
      } else if (kept.length > 0) {
        toastManager.add({
          type: "warning",
          title: m(msg("Stashed images did not attach")),
          description: m(
            msg`${plural(
              { count: kept.length },
              {
                one: part`That prompt was restored or deleted before ${{ count: kept.length }} image finished saving. Re-attach it if you still need it.`,
                other: part`That prompt was restored or deleted before ${{ count: kept.length }} images finished saving. Re-attach them if you still need them.`,
              },
            )}`,
          ),
          data: { hideCopyButton: true },
        });
      }
    };
    await stashAndEncode().finally(() => stashInFlightRef.current.delete(snapshotKey));
  };
  const stashCurrentPromptStable = useStableCallback(stashCurrentPrompt);

  const toggleStashMenu = () => {
    if (isComposerCollapsedMobile) {
      expandMobileComposer();
      setIsStashMenuOpen(true);
      return;
    }
    setIsStashMenuOpen((open) => !open);
  };
  const toggleStashMenuStable = useStableCallback(toggleStashMenu);

  const [stashMenuClosesOn, setStashMenuClosesOn] = useState({ prompt, composerMenuOpen });
  if (
    stashMenuClosesOn.prompt !== prompt ||
    stashMenuClosesOn.composerMenuOpen !== composerMenuOpen
  ) {
    setStashMenuClosesOn({ prompt, composerMenuOpen });
    if (stashMenuClosesOn.prompt !== prompt || composerMenuOpen) setIsStashMenuOpen(false);
  }

  const embedded = use(BackgroundThreadContext);
  // Read at event time, so the scope registers once per mounted composer instead of
  // re-registering (and reshuffling capture-scope priority) whenever a guard flips.
  const handleStashShortcut = useStableCallback((event: KeyboardEvent) => {
    // Always claim the shortcut so the browser save dialog never opens,
    // even when the composer is in a state that can't stash.
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (isCommandPaletteOpen() || isRevertingCheckpoint()) return;
    if (isContextMenuOpen() || document.querySelector(OPEN_MODAL_DIALOG_SELECTOR) !== null) return;
    if (!embedded && document.querySelector(OPEN_SHEET_SELECTOR) !== null) return;
    if (embedded && !isSideChatCommandTarget(event.target)) return;
    if (
      event.target instanceof Element &&
      isEditableFocused(event.target) &&
      event.target.closest('[data-testid="composer-editor"]') === null &&
      !isInsideRestingComposerControlScope(event.target)
    ) {
      return;
    }
    if (pendingUserInputs.length > 0) {
      setIsStashMenuOpen((open) => !open);
      return;
    }
    if (projectSelectionRequired || activePendingProgress !== null) return;
    if (editingQueuedMessage && !editingQueuedMessage.canMoveToStash) return;
    void stashCurrentPromptStable();
  });
  // Capture phase while the composer is mounted, so Mod+S never reaches the browser's save
  // dialog even when a focused widget (the model picker search) stops the key.
  const hiddenThread = use(HiddenThreadContext);
  const readShortcutContext = useStableCallback(() => ({
    terminalOpen: Boolean(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        routeThreadRef,
      ).terminalOpen,
    ),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the capture-phase stash shortcut with the command registry while the composer is mounted
  useEffect(() => {
    if (hiddenThread) return;
    return registerCommands(
      { "composer.stash": handleStashShortcut },
      {
        capture: true,
        context: readShortcutContext,
        // A side chat's composer claims the keys pressed in its pane or its popups; the main one takes the rest.
        when: (event) => isSideChatShortcutTarget(event.target) === embedded,
      },
    );
  }, [embedded, hiddenThread, handleStashShortcut, readShortcutContext]);

  return {
    stashQueue,
    isStashMenuOpen,
    setIsStashMenuOpen,
    stashPulseKey,
    restoreStashEntryStable,
    deleteStashEntryStable,
    toggleStashMenuStable,
  };
}
