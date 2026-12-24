import { useMessages, msg, plural, part } from "gt-react";
import { pastedSecretReferenceFiles } from "@t2code/client-runtime/secret-request";
import { readLocalApi } from "../../localApi";
import { isQueuedEditDraftOwned } from "./queuedRunEditState";
import { restoreComposerSendRecovery } from "../../lib/composerSendRecovery";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t2code/client-runtime/environment";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { SpaceContextSelector } from "@t2code/contracts";
import type { ChatComposerProps } from "./ChatComposer";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t2code/contracts/chatAttachment";
import type { ComposerContextRecord, ThreadContextRecord } from "@t2code/contracts/composerContext";
import type { PreviewAnnotationPayload } from "@t2code/contracts/ipc";
import { type ComposerContextRecord, type EnvironmentId, PROVIDER_SEND_TURN_MAX_ATTACHMENTS, type PreviewAnnotationPayload, type ThreadContextRecord } from "@t2code/contracts";
import { type ComposerFileAttachment, type ComposerThreadDraftState, type PersistedComposerFileAttachment, type PersistedComposerImageAttachment, composerFileDedupKey, composerFileMatchesReattachMarker, composerFileNeedsReattach, composerTargetKey, hydrateImagesFromPersisted, useComposerDraftStore } from "../../composerDraftStore";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { MAX_STASH_ENTRIES, type PromptStashEntry, partitionStashAttachments, usePromptStashStore } from "../../promptStashStore";
import type { PendingUserInputProgress } from "../../pendingUserInput";
import { type PendingUserInput } from "../../session-logic";
import { type ReviewCommentContext } from "../../reviewCommentContext";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import { restoreTrailingTokenSpace } from "@t2code/shared/composerInlineTokens";
import { collectComposerPromptInlineTokens } from "@t2code/client-runtime/composer-editor/mentions";
import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import { compressImageForStash } from "../../lib/imageCompression";
import { formatInlineContextReference, removeInlineContextReference } from "@t2code/client-runtime/composer-editor/inline-context-references";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isContextMenuOpen } from "../../contextMenuFallback";
import { pendingDraftWork } from "./pendingDraftWork";
import { countPreparingComposerImages } from "./preparingComposerImages";
import { asKnownContextRecord, isResponseContextRecord, previewAnnotationContextRecord, reviewCommentContextRecord, terminalContextRecord } from "~/lib/composerContextRecords";
import { randomUUID } from "~/lib/utils";
import { readAttachmentUpload, releaseAttachmentUpload, releasePersistedAttachmentUpload, verifyStashedAttachmentUpload } from "../../lib/attachmentUploadQueue";
import { forgetVoiceRecording, readVoiceRecording } from "../../lib/voiceRecordingStore";
import { remainingComposerAttachmentSlots } from "./composerThreadImport";
import { composerImageDedupKey } from "./composerAttachmentFiles";
import { replaceComposerContextReferences, toKindScopedComposerContextId } from "@t2code/shared/composerContextReferences";
import { resizeSnapShotSource } from "../../lib/snapShotSource";
import { registerCommands } from "../../shortcuts/dispatcher";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { toastManager } from "../ui/toast";
import type { useComposerTriggerState } from "./useComposerTriggerState";
import { type Dispatch, type RefObject, type SetStateAction, use, useEffect, useRef, useState } from "react";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { isInsideRestingComposerControlScope } from "./composerEventScope";
import { isEditableFocused } from "../../lib/editableFocus";
import { isSideChatCommandTarget, isSideChatShortcutTarget } from "./useChatShortcuts";
import { useStableCallback } from "../../hooks/useStableCallback";

const OPEN_MODAL_DIALOG_SELECTOR =
  ':is([data-slot="dialog-popup"], [data-slot="media-dialog-popup"], [data-slot="alert-dialog-popup"], [data-slot="command-dialog-popup"], [data-slot="sidebar"][data-mobile="true"]):is([data-open],[data-ending-style])';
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
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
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
  readonly hasPendingKeys?: boolean;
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
    selectors?: ReadonlyArray<SpaceContextSelector>,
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
  const m = useMessages();
  const {
    environmentId,
    linkedEnvironments,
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
  const navigate = useNavigate();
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
  const [openMenuAnchor, setOpenMenuAnchor] = useState<{
    readonly prompt: string;
    readonly composerMenuOpen: boolean;
  } | null>(null);
  const closeStashMenu = () => setOpenMenuAnchor(null);
  const toggleOpen = () =>
    setOpenMenuAnchor((current) => (current === null ? { prompt, composerMenuOpen } : null));
  if (openMenuAnchor !== null) {
    if (openMenuAnchor.prompt !== prompt) {
      setOpenMenuAnchor(null);
    } else if (openMenuAnchor.composerMenuOpen !== composerMenuOpen) {
      setOpenMenuAnchor(composerMenuOpen ? null : { prompt, composerMenuOpen });
    }
  }
  // Each stash bumps the key; the badge replays its one-shot pulse animation per key.
  const [stashPulseKey, setStashPulseKey] = useState(0);
  const stashInFlightRef = useRef<Set<string>>(new Set());

  const stashQueue = usePromptStashStore((state) => state.entries);
  const stashEntryToQueue = usePromptStashStore((state) => state.stashEntry);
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

  const currentEnvironment = useStableCallback(() => environmentId);
  const refuseOwnedEditMutation = () => {
    if (editingQueuedMessage?.canMoveToStash || !isQueuedEditDraftOwned(composerDraftTarget))
      return false;
    toastManager.add({
      type: "info",
      title: m(msg("Finish the queued edit first")),
      description: m(
        msg(
          "Save the queued message or use Save recovery before stashing or restoring into this edit. You can still delete other stash entries to free space.",
        ),
      ),
    });
    return true;
  };

  const restoreStashEntry = async (
    menuEntry: PromptStashEntry,
    options?: { fanoutAttemptIds?: ReadonlyArray<string>; allowUncertain?: boolean },
  ) => {
    if (refuseOwnedEditMutation()) return;
    if (menuEntry.recovery) {
      if (menuEntry.recovery.fanout && !options) {
        for (const attempt of menuEntry.recovery.fanout.attempts) {
          const uncertain = attempt.outcome === "uncertain";
          toastManager.add({
            type: uncertain || attempt.outcome === "failed" ? "warning" : "info",
            title: `${attempt.selection.model.slice(0, 160)}: ${attempt.outcome}`,
            description: m(msg("Saved model options: {options}. {details}"), {
              options: JSON.stringify(attempt.selection.options ?? []).slice(0, 1000),
              details: uncertain
                ? m(
                    msg(
                      "The environment may have accepted this send. Check its thread before retrying.",
                    ),
                  )
                : m(msg("Accepted models are excluded from recovery sends.")),
            }),
            ...(uncertain
              ? {
                  timeout: 0,
                  data: {
                    secondaryActionProps: {
                      children: m(msg("Restore this model anyway")),
                      onClick: async () => {
                        const confirmed = await readLocalApi()?.dialogs.confirm(
                          m(
                            msg(
                              "This model's earlier request may already be running. Check its thread first. Restore it for a new send that could create a duplicate thread?",
                            ),
                          ),
                        );
                        if (confirmed)
                          await restoreStashEntry(menuEntry, {
                            fanoutAttemptIds: [attempt.id],
                            allowUncertain: true,
                          });
                      },
                    },
                  },
                }
              : attempt.outcome === "failed" || attempt.outcome === "not-sent"
                ? {
                    data: {
                      secondaryActionProps: {
                        children: m(msg("Restore only this model")),
                        onClick: () =>
                          restoreStashEntry(menuEntry, { fanoutAttemptIds: [attempt.id] }),
                      },
                    },
                  }
                : {}),
            ...(uncertain || attempt.outcome === "accepted"
              ? {
                  actionProps: {
                    children: m(msg("Open thread")),
                    onClick: () => {
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(
                          scopeThreadRef(menuEntry.recovery!.environmentId, attempt.threadId),
                        ),
                      });
                    },
                  },
                }
              : {}),
          });
        }
      }
      try {
        const restored = await restoreComposerSendRecovery({
          entryId: menuEntry.id,
          ...options,
          environmentId,
          target: composerDraftTarget,
          isCurrent: () =>
            !isRevertingCheckpoint() &&
            !isQueuedEditDraftOwned(composerDraftTarget) &&
            isComposerDraftTargetOpen(composerTargetKey(composerDraftTarget)),
        });
        promptRef.current = restored.prompt;
        setComposerCursor(collapseExpandedComposerCursor(restored.prompt, restored.prompt.length));
        setComposerTrigger(null);
        closeStashMenu();
        toastManager.add({
          type: restored.expiredFiles.length ? "warning" : "info",
          title: m(msg("Recovery prompt copied to the composer")),
          description: [
            m(msg("The recovery copy stays in the stash until you delete it.")),
            menuEntry.recovery.queuedEdit
              ? menuEntry.recovery.queuedEdit.saveOutcome === "uncertain"
                ? m(
                    msg(
                      "The earlier queued-edit request may have committed. Check the thread before a new send.",
                    ),
                  )
                : m(msg("The old run left the queue. This is a separate draft for a new send."))
              : "",
            restored.fanoutRetry
              ? restored.fanoutRetry.uncertain
                ? m(msg("You explicitly selected an uncertain model. A new send may duplicate it."))
                : m(msg("Only definite failures and unsent models were selected."))
              : "",
            restored.expiredFiles.length
              ? m(msg`Attach expired files again: ${{ files: restored.expiredFiles.join(", ") }}.`)
              : "",
          ]
            .filter(Boolean)
            .join(" "),
        });
      } catch (error) {
        const origin = menuEntry.recovery;
        toastManager.add({
          type: "error",
          title: m(msg("Could not restore the recovery prompt")),
          description:
            error instanceof Error ? error.message : m(msg("Could not restore this prompt.")),
          actionProps: {
            children: m(msg("Open original composer")),
            onClick: () => {
              void navigate(
                origin.draftId
                  ? { to: "/draft/$draftId", params: { draftId: origin.draftId } }
                  : {
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(
                        scopeThreadRef(origin.environmentId, origin.threadId),
                      ),
                    },
              );
            },
          },
        });
      }
      return;
    }
    const filesToVerify = menuEntry.files ?? [];
    if (
      (menuEntry.secretEnvironmentId !== undefined &&
        menuEntry.secretEnvironmentId !== environmentId) ||
      filesToVerify.some((file) => file.environmentId !== environmentId)
    ) {
      toastManager.add({
        type: "error",
        title: m(msg("Stashed files belong to another environment")),
        description: m(msg("Restore this prompt in the environment that received its files.")),
      });
      return;
    }
    // Restoring drops a thread this machine cannot read, so keep the entry for one that can.
    if (
      menuEntry.records?.some((candidate) => {
        const record = asKnownContextRecord(candidate);
        return (
          record?.kind === "thread" &&
          record.environmentId !== environmentId &&
          !linkedEnvironments.has(record.environmentId)
        );
      })
    ) {
      toastManager.add({
        type: "error",
        title: m(msg("Stashed thread mentions belong to another environment")),
        description: m(msg("Restore this prompt in an environment that can read those threads.")),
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
    closeStashMenu();

    // An expired upload restores as a needs-reattach row instead of a reference
    // the next send would fail to verify. Verify BEFORE taking: the take
    // removes the entry from durable storage, and a tab closed during this
    // await must still find it there after reload.
    const verifications = await Promise.all(
      filesToVerify.map((file) =>
        verifyStashedAttachmentUpload({ environmentId, attachmentId: file.attachmentId }),
      ),
    );
    const missingFiles = filesToVerify.filter(
      (_, index) => verifications[index]?.status === "missing",
    );
    // A voice recording outlives its pending upload; it restores as bytes that upload again.
    const recoveredRecordings = await Promise.all(missingFiles.map(readVoiceRecording));
    const recoveredFiles = new Map(
      missingFiles.flatMap((file, index) => {
        const recording = recoveredRecordings[index];
        return recording ? [[file.attachmentId, recording] as const] : [];
      }),
    );
    const expiredAttachmentIds = new Set(
      missingFiles
        .filter((file) => !recoveredFiles.has(file.attachmentId))
        .map((file) => file.attachmentId),
    );

    // A thread switch during the verify await would mix the new thread's
    // prompt with this invocation's captured target. Nothing was taken yet,
    // so abort and leave the entry restorable where the user now is.
    if (
      refuseOwnedEditMutation() ||
      isRevertingCheckpoint() ||
      currentEnvironment() !== environmentId ||
      !isComposerDraftTargetOpen(composerTargetKey(composerDraftTarget)) ||
      refuseRestoreDuringQuestion(menuEntry)
    ) {
      return;
    }

    const { entry, durable } = takeStashEntry(menuEntry.id);
    if (!entry) return;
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
    }

    const rewrittenContextIds =
      entry.records || entry.selectors
        ? importContextRecords(entry.records ?? [], null, composerDraftTarget, entry.selectors)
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
          ? `${currentPrompt.trimEnd()}\n\n${restoredPrompt}`
          : restoredPrompt;
    let promptChanged = nextPrompt !== currentPrompt;
    if (promptChanged) {
      promptRef.current = nextPrompt;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
      setComposerCursor(collapseExpandedComposerCursor(nextPrompt, nextPrompt.length));
      setComposerTrigger(null);
    }

    let unrestoredFileNames: string[] = [];
    const expiredFileNames: string[] = [];
    const stashedFiles = entry.files ?? [];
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
      const existingFileKeys = new Set(composerFilesNow.map(composerFileDedupKey));
      const reattachMarkers = composerFilesNow.filter(composerFileNeedsReattach);
      const restoredMarkerIds = new Set<string>();
      const duplicateFiles: PersistedComposerFileAttachment[] = [];
      const markerReplacements: ComposerFileAttachment[] = [];
      const appendedFiles: ComposerFileAttachment[] = [];
      const unrestoredFileIds: string[] = [];
      for (const file of stashedFiles) {
        const expired = expiredAttachmentIds.has(file.attachmentId);
        const key = composerFileDedupKey(file);
        const restored: ComposerFileAttachment = {
          type: "file",
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          file: recoveredFiles.get(file.attachmentId) ?? null,
          ...(file.source ? { source: file.source } : {}),
          ...(expired || recoveredFiles.has(file.attachmentId)
            ? {}
            : { uploadedAttachmentId: file.attachmentId, uploadEnvironmentId: environmentId }),
        };
        if (existingFileIds.has(file.id)) {
          if (!expired && !retainedUploadIds.has(file.attachmentId)) {
            duplicateFiles.push(file);
          }
          continue;
        }
        const reattachMarker = reattachMarkers.find(
          (marker) =>
            !restoredMarkerIds.has(marker.id) && composerFileMatchesReattachMarker(marker, file),
        );
        if (reattachMarker) {
          restoredMarkerIds.add(reattachMarker.id);
          existingFileKeys.add(key);
          if (expired) {
            expiredFileNames.push(file.name);
            unrestoredFileIds.push(file.id);
          } else {
            existingFileIds.add(file.id);
            retainedUploadIds.add(file.attachmentId);
            markerReplacements.push(restored);
          }
          continue;
        }
        if (existingFileKeys.has(key)) {
          if (!expired && !retainedUploadIds.has(file.attachmentId)) {
            duplicateFiles.push(file);
          }
          unrestoredFileIds.push(file.id);
          continue;
        }
        existingFileIds.add(file.id);
        existingFileKeys.add(key);
        if (expired) {
          expiredFileNames.push(file.name);
        } else {
          retainedUploadIds.add(file.attachmentId);
        }
        appendedFiles.push(restored);
      }
      const capacity = remainingComposerAttachmentSlots(
        (draftNow?.images.length ?? 0) +
          composerFilesNow.length +
          countPreparingComposerImages(attachmentTargetKey),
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
        setComposerCursor(collapseExpandedComposerCursor(chipFreePrompt, chipFreePrompt.length));
        promptChanged = true;
      }
      // A non-durable take can resurrect the stash entry after a reload;
      // deleting these uploads would leave it pointing at nothing.
      if (durable) {
        for (const file of duplicateFiles) {
          releasePersistedAttachmentUpload({
            id: file.id,
            environmentId,
            attachmentId: file.attachmentId,
          });
        }
        for (const file of skippedFiles) {
          forgetVoiceRecording(file.name);
          if (file.uploadedAttachmentId) {
            releasePersistedAttachmentUpload({
              id: file.id,
              environmentId,
              attachmentId: file.uploadedAttachmentId,
            });
          }
        }
      }
      const restoredFiles = [...markerReplacements, ...filesToAppend];
      if (restoredFiles.length > 0) {
        addComposerDraftFiles(composerDraftTarget, restoredFiles, { appendReference: true });
        const restoredFilePrompt = getComposerDraft(composerDraftTarget)?.prompt;
        if (restoredFilePrompt !== undefined && restoredFilePrompt !== promptRef.current) {
          promptRef.current = restoredFilePrompt;
          setComposerCursor(
            collapseExpandedComposerCursor(restoredFilePrompt, restoredFilePrompt.length),
          );
          setComposerTrigger(null);
          promptChanged = true;
        }
      }
    }

    let unrestoredImageNames: string[] = [];
    if (entry.attachments.length > 0) {
      // The store, not the composer's refs: a paste that just finished is already in the store
      // and no longer counted as preparing, and files restored above are already in it too.
      const attachmentDraft = getComposerDraft(composerDraftTarget) ?? { images: [], files: [] };
      const existingIds = new Set(attachmentDraft.images.map((image) => image.id));
      // Filter on the draft store's dedupe key, against the draft and earlier stashed images
      // alike. Counting a duplicate against capacity would burn a slot the store then refuses
      // to fill, pushing a genuinely unique image into the overflow list for nothing.
      const existingDedupKeys = new Set(attachmentDraft.images.map(composerImageDedupKey));
      const capacity = remainingComposerAttachmentSlots(
        attachmentDraft.images.length +
          attachmentDraft.files.length +
          countPreparingComposerImages(attachmentTargetKey),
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
        addComposerDraftImages(composerDraftTarget, restoredImages, {
          onCapacityExceeded: (image) => skippedImages.push(image),
        });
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
        setComposerCursor(collapseExpandedComposerCursor(chipFreePrompt, chipFreePrompt.length));
        promptChanged = true;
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
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAtEnd();
      });
    }
  };
  const restoreStashEntryStable = useStableCallback(restoreStashEntry);

  const deleteStashEntry = (entry: PromptStashEntry) => {
    if (usePromptStashStore.getState().activeRecoveryIds.includes(entry.id)) {
      toastManager.add({
        type: "info",
        title: m(msg("Wait for this send to finish")),
        description: m(msg("Its recovery copy can be deleted after the send finishes.")),
      });
      return;
    }
    const { entry: removed, durable } = takeStashEntry(entry.id);
    if (!stashQueue.some((candidate) => candidate.id !== entry.id)) {
      closeStashMenu();
    }
    if (durable && removed) {
      for (const file of removed.files ?? []) {
        forgetVoiceRecording(file.name);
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
    if (refuseOwnedEditMutation()) return;
    if (input.hasPendingKeys) {
      toastManager.add({
        type: "info",
        title: m(msg("Secure or remove pending keys before stashing.")),
      });
      return;
    }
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
    if (useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.fanoutRetry) {
      toastManager.add({
        type: "info",
        title: m(msg("Keep the recovered fanout in this composer")),
        description: m(
          msg(
            "Its original recovery is in the stash. Send this retry, or open a fresh draft to choose different models; manual stashing cannot discard its exact retry choices.",
          ),
        ),
      });
      return;
    }
    const replyTo = getComposerDraft(composerDraftTarget)?.replyTo;
    // Leading whitespace can be code indentation, so only trailing whitespace is dropped.
    const trimmedPrompt = promptRef.current.trimEnd();
    // A trailing chip only parses with whitespace after it, so keep one space to restore it.
    const prompt = restoreTrailingTokenSpace(trimmedPrompt, collectComposerPromptInlineTokens);
    const attachmentDraft = readAttachmentDraft();
    const images = [...attachmentDraft.images];
    const files = [...attachmentDraft.files];
    const storedContextDraft = useComposerDraftStore
      .getState()
      .getComposerDraft(composerDraftTarget)?.contextDraft;
    const stashedSelectors = storedContextDraft?.selectors;
    const stashedRecords: ComposerContextRecord[] = [
      ...(storedContextDraft?.records ?? []),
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
        toggleOpen();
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
        ...(pastedSecretReferenceFiles(prompt).length
          ? { secretEnvironmentId: environmentId }
          : {}),
        attachments: [],
        ...(stashedFiles.length > 0 ? { files: stashedFiles } : {}),
        droppedImageNames: [],
        unreadableImageNames: [],
        pendingImageCount: images.length,
        ...(stashedSelectors?.length ? { selectors: stashedSelectors } : {}),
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
        useComposerDraftStore.getState().setContextDraft(stashTarget, undefined);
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
        const result = await compressImageForStash(image.file, undefined, {
          resize: readResizeImageAttachments(),
        });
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
        sourceImageIds: images.map((image) => image.id),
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
      setOpenMenuAnchor({ prompt, composerMenuOpen });
      return;
    }
    toggleOpen();
  };
  const toggleStashMenuStable = useStableCallback(toggleStashMenu);

  const embedded = use(BackgroundThreadContext);
  const view = useOwnerWindow();
  // Read at event time, so the scope registers once per mounted composer instead of
  // re-registering (and reshuffling capture-scope priority) whenever a guard flips.
  const handleStashShortcut = useStableCallback((event: KeyboardEvent) => {
    // Always claim the shortcut so the browser save dialog never opens,
    // even when the composer is in a state that can't stash.
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (isCommandPaletteOpen(view) || isRevertingCheckpoint()) return;
    if (isContextMenuOpen() || view.document.querySelector(OPEN_MODAL_DIALOG_SELECTOR) !== null)
      return;
    if (!embedded && view.document.querySelector(OPEN_SHEET_SELECTOR) !== null) return;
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
      toggleOpen();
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
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- registers the capture-phase stash shortcut with the command registry while the composer is mounted
  useEffect(() => {
    if (hiddenThread) return;
    return registerCommands(
      { "composer.stash": handleStashShortcut },
      {
        capture: true,
        view,
        context: readShortcutContext,
        // A side chat's composer claims the keys pressed in its pane or its popups; the main one takes the rest.
        when: (event) => isSideChatShortcutTarget(event.target) === embedded,
      },
    );
  }, [embedded, hiddenThread, handleStashShortcut, readShortcutContext, view]);

  return {
    stashQueue,
    isStashMenuOpen: openMenuAnchor !== null,
    closeStashMenu,
    stashPulseKey,
    restoreStashEntryStable,
    deleteStashEntryStable,
    toggleStashMenuStable,
  };
}
