import { useMessages, msg, plural, part } from "gt-react";

import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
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
  composerFileDedupKey,
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  composerTargetKey,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import {
  MAX_STASH_ENTRIES,
  type PromptStashEntry,
  partitionStashAttachments,
  selectThreadStashEntries,
  usePromptStashStore,
} from "../../promptStashStore";
import {
  type StashedEntrySendPayload,
  buildStashedEntrySendPayload,
} from "./composerStashDeck.logic";
import type { PendingUserInputProgress } from "../../pendingUserInput";
import { type PendingUserInput } from "../../session-logic";
import { type ReviewCommentContext } from "../../reviewCommentContext";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import { collectComposerPromptInlineTokens } from "@t3tools/client-runtime/composer-editor/mentions";
import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import { compressImageForStash } from "../../lib/imageCompression";
import {
  formatInlineContextReference,
  removeInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isContextMenuOpen } from "../../contextMenuFallback";
import { pendingDraftWork } from "./pendingDraftWork";
import { countPreparingComposerImages } from "./preparingComposerImages";
import {
  asKnownContextRecord,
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
import { forgetVoiceRecording, readVoiceRecording } from "../../lib/voiceRecordingStore";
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
import { useOwnerWindow } from "../../lib/ownerWindow";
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

export interface DirectSendStashedEntryInput {
  readonly entry: PromptStashEntry;
  readonly payload: StashedEntrySendPayload;
  readonly onAccepted: () => void;
  readonly onFailure: () => void;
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
  /** Sends a stashed card directly without disturbing the active composer draft. */
  readonly onDirectSendStashEntry?: ((request: DirectSendStashedEntryInput) => boolean) | undefined;
}) {
  const m = useMessages();
  const view = useOwnerWindow();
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
    onDirectSendStashEntry,
  } = input;
  const stashScopeKey = scopedThreadKey(routeThreadRef);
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
  const entryActionInFlightRef = useRef<Set<string>>(new Set());

  const allStashEntries = usePromptStashStore((state) => state.entries);
  const stashQueue = selectThreadStashEntries(allStashEntries, stashScopeKey);
  const stashEntryToQueue = usePromptStashStore((state) => state.stashEntry);
  const takeStashEntry = usePromptStashStore((state) => state.takeEntry);
  const swapStashEntry = usePromptStashStore((state) => state.swapEntry);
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

  type PreparedFrontDraftForStash =
    | { readonly status: "empty" }
    | { readonly status: "blocked" }
    | {
        readonly status: "ready";
        readonly entry: PromptStashEntry;
        readonly images: ReadonlyArray<ComposerImageAttachment>;
        readonly reviewCommentIds: ReadonlyArray<string>;
        readonly previewAnnotationIds: ReadonlyArray<string>;
        readonly snapshotKey: string;
        readonly stashTarget: ChatComposerProps["composerDraftTarget"];
        readonly movedQueuedMessage: NonNullable<typeof editingQueuedMessage> | null;
      };

  const prepareCurrentDraftForStash = (mode: "stash" | "swap"): PreparedFrontDraftForStash => {
    const liveDraft = getComposerDraft(composerDraftTarget);
    const replyTo = liveDraft?.replyTo ?? null;
    // Leading whitespace can be code indentation, so only trailing whitespace is dropped.
    const trimmedPrompt = promptRef.current.trimEnd();
    // A trailing chip only parses with whitespace after it, so keep one space to restore it.
    const normalizedPrompt = restoreTrailingTokenSpace(
      trimmedPrompt,
      collectComposerPromptInlineTokens,
    );
    // Explicit stashes snapshot the live composer refs; card swaps read the store directly
    // because composer refs can lag one render behind a just-cleared draft.
    const attachmentDraft =
      mode === "swap"
        ? { images: liveDraft?.images ?? [], files: liveDraft?.files ?? [] }
        : readAttachmentDraft();
    const images = [...attachmentDraft.images];
    const files = [...attachmentDraft.files];
    const terminalContexts =
      mode === "swap" ? (liveDraft?.terminalContexts ?? []) : readTerminalContexts();
    const threadContexts =
      mode === "swap" ? (liveDraft?.threadContexts ?? []) : composerThreadContexts;
    const reviewComments =
      mode === "swap" ? (liveDraft?.reviewComments ?? []) : composerReviewComments;
    const previewAnnotations =
      mode === "swap" ? (liveDraft?.previewAnnotations ?? []) : composerPreviewAnnotations;
    const stashedRecords: ComposerContextRecord[] = [
      ...(replyTo ? [replyTo] : []),
      ...threadContexts,
      ...(liveDraft?.environmentContexts ?? []),
      ...terminalContexts.map(terminalContextRecord),
      ...reviewComments.map(reviewCommentContextRecord),
      ...previewAnnotations.map((annotation) =>
        previewAnnotationContextRecord(annotation, {
          screenshotContextId: images.some((image) => image.id === annotation.id)
            ? annotation.id
            : undefined,
        }),
      ),
    ];
    const hasFrontContent =
      normalizedPrompt.trim().length > 0 ||
      images.length > 0 ||
      files.length > 0 ||
      stashedRecords.length > 0;
    if (!hasFrontContent) {
      return { status: "empty" };
    }
    if (input.hasPendingKeys) {
      toastManager.add({
        type: "info",
        title: m(msg("Secure or remove pending keys before stashing.")),
      });
      return { status: "blocked" };
    }
    // Stashing clears the draft. A pasted attachment still downloading would then land in the
    // emptied composer instead of travelling with the entry it belongs to.
    if (pendingDraftWork.has(attachmentTargetKey)) {
      toastManager.add({
        type: "info",
        title: m(msg("Still bringing attached context into this message.")),
        description: m(msg("Stash again once its chip resolves.")),
      });
      return { status: "blocked" };
    }
    // The snapshot only holds compressed images; a still-compressing one would land in the
    // emptied composer instead of travelling with this entry.
    if (countPreparingComposerImages(attachmentTargetKey) > 0) {
      toastManager.add({
        type: "info",
        title: m(msg("Still compressing a pasted image.")),
        description: m(msg("Stash again once it finishes compressing.")),
      });
      return { status: "blocked" };
    }
    if (editingQueuedMessage && !editingQueuedMessage.canMoveToStash) {
      return { status: "blocked" };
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
      return { status: "blocked" };
    }
    const stashedFiles: PersistedComposerFileAttachment[] = [];
    for (const file of files) {
      if (composerFileNeedsReattach(file)) {
        toastManager.add({
          type: "error",
          title: m(msg("Attach dropped files again or remove them before stashing")),
        });
        return { status: "blocked" };
      }
      const upload = readAttachmentUpload(file.id);
      if (upload?.status !== "ready" || upload.environmentId !== environmentId) {
        toastManager.add({
          type: "error",
          title: m(msg("Wait for file uploads before stashing this prompt")),
        });
        return { status: "blocked" };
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
    const attachmentKey = images
      .map((image) => `image:${image.id}`)
      .concat(files.map((file) => `file:${file.id}`))
      .join(",");
    const snapshotKey = [String(composerDraftTarget), normalizedPrompt, attachmentKey].join("\n");
    const entryId = randomUUID();
    const entry: PromptStashEntry = {
      id: entryId,
      createdAt: new Date().toISOString(),
      prompt: normalizedPrompt,
      threadKey: stashScopeKey,
      ...(pastedSecretReferenceFiles(normalizedPrompt).length
        ? { secretEnvironmentId: environmentId }
        : {}),
      attachments: [],
      ...(stashedFiles.length > 0 ? { files: stashedFiles } : {}),
      droppedImageNames: [],
      unreadableImageNames: [],
      pendingImageCount: images.length,
      ...(stashedRecords.length > 0 ? { records: stashedRecords } : {}),
    };
    return {
      status: "ready",
      entry,
      images,
      reviewCommentIds: reviewComments.map((comment) => comment.id),
      previewAnnotationIds: previewAnnotations.map((annotation) => annotation.id),
      snapshotKey,
      stashTarget: composerDraftTarget,
      movedQueuedMessage: editingQueuedMessage ?? null,
    };
  };

  const clearFrontComposerDraft = (
    stashTarget: ChatComposerProps["composerDraftTarget"],
    images: ReadonlyArray<ComposerImageAttachment>,
    reviewCommentIds: ReadonlyArray<string>,
    previewAnnotationIds: ReadonlyArray<string>,
  ) => {
    const targetOpen = isComposerDraftTargetOpen(composerTargetKey(stashTarget));
    if (targetOpen) promptRef.current = "";
    clearComposerDraftPromptAndImages(stashTarget);
    clearComposerDraftTerminalContexts(stashTarget);
    setComposerDraftThreadContexts(stashTarget, []);
    setComposerDraftEnvironmentContexts(stashTarget, []);
    setComposerDraftReplyTo(stashTarget, null);
    for (const commentId of reviewCommentIds) {
      removeComposerDraftReviewComment(stashTarget, commentId);
    }
    for (const annotationId of previewAnnotationIds) {
      releaseAttachmentUpload(annotationId);
      removeComposerDraftPreviewAnnotation(stashTarget, annotationId);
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

  const encodeAndFinalizeStashedImages = async (
    entryId: string,
    images: ReadonlyArray<ComposerImageAttachment>,
    durable: boolean,
  ) => {
    if (images.length === 0) return;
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
      if (!imagesDurable && durable) {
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

  const validateStashEntryForEnvironment = (menuEntry: PromptStashEntry): boolean => {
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
      return false;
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
      return false;
    }
    if (refuseRestoreDuringQuestion(menuEntry)) return false;
    // Taking the entry now would leave its images nowhere to land once they finish saving.
    const savingImages = usePromptStashStore
      .getState()
      .entries.find((candidate) => candidate.id === menuEntry.id)?.pendingImageCount;
    if (savingImages) {
      toastManager.add({
        type: "info",
        title: m(msg("Restore this prompt once its images are saved.")),
      });
      return false;
    }
    return true;
  };

  const restoreStashEntry = async (menuEntry: PromptStashEntry) => {
    if (entryActionInFlightRef.current.has(menuEntry.id)) return;
    if (!validateStashEntryForEnvironment(menuEntry)) return;

    // Pre-flight the active front draft before touching the clicked card so a blocked
    // front draft (e.g. failed file upload or pending keys) never loses either side.
    const initialFrontCheck = prepareCurrentDraftForStash("swap");
    if (initialFrontCheck.status === "blocked") return;

    entryActionInFlightRef.current.add(menuEntry.id);
    const runRestore = async () => {
      closeStashMenu();

      const filesToVerify = menuEntry.files ?? [];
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
        isRevertingCheckpoint() ||
        currentEnvironment() !== environmentId ||
        !isComposerDraftTargetOpen(composerTargetKey(composerDraftTarget)) ||
        refuseRestoreDuringQuestion(menuEntry)
      ) {
        return;
      }

      // Re-snapshot the front draft right before committing the swap in case the user typed
      // during file upload verification.
      const frontDraft = prepareCurrentDraftForStash("swap");
      if (frontDraft.status === "blocked") return;

      let entry: PromptStashEntry | null = null;
      let durable = true;
      let swappedFront: Extract<PreparedFrontDraftForStash, { status: "ready" }> | null = null;

      if (frontDraft.status === "ready") {
        const swapped = swapStashEntry(menuEntry.id, frontDraft.entry);
        if (!swapped.written || !swapped.entry) {
          if (!swapped.written && swapped.entry === null) {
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
          }
          return;
        }
        entry = swapped.entry;
        durable = swapped.durable;
        swappedFront = frontDraft;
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
        if (frontDraft.movedQueuedMessage) {
          const moved = await frontDraft.movedQueuedMessage.onMovedToStash({
            unstash: () => {
              takeStashEntry(frontDraft.entry.id);
              stashEntryToQueue(entry!);
            },
            clearComposer: () =>
              clearFrontComposerDraft(
                frontDraft.stashTarget,
                frontDraft.images,
                frontDraft.reviewCommentIds,
                frontDraft.previewAnnotationIds,
              ),
          });
          if (!moved) return;
        } else {
          clearFrontComposerDraft(
            frontDraft.stashTarget,
            frontDraft.images,
            frontDraft.reviewCommentIds,
            frontDraft.previewAnnotationIds,
          );
        }
        pulseStashBadge();
      } else {
        const taken = takeStashEntry(menuEntry.id);
        entry = taken.entry;
        durable = taken.durable;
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
        // Clear any leftover whitespace-only draft without creating an empty stash card.
        if (promptRef.current.length > 0) {
          promptRef.current = "";
          setComposerDraftPrompt(composerDraftTarget, "");
        }
      }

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
      if (restoredPrompt !== currentPrompt) {
        promptRef.current = restoredPrompt;
        setComposerDraftPrompt(composerDraftTarget, restoredPrompt);
        setComposerCursor(collapseExpandedComposerCursor(restoredPrompt, restoredPrompt.length));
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

      view.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAtEnd();
      });

      if (swappedFront && swappedFront.images.length > 0) {
        await encodeAndFinalizeStashedImages(swappedFront.entry.id, swappedFront.images, durable);
      }
    };
    await runRestore().finally(() => {
      entryActionInFlightRef.current.delete(menuEntry.id);
    });
  };
  const restoreStashEntryStable = useStableCallback(restoreStashEntry);

  const sendStashEntry = async (menuEntry: PromptStashEntry) => {
    if (!onDirectSendStashEntry) return;
    if (entryActionInFlightRef.current.has(menuEntry.id)) return;
    if (!validateStashEntryForEnvironment(menuEntry)) return;

    entryActionInFlightRef.current.add(menuEntry.id);
    const runDirectSend = async () => {
      const filesToVerify = menuEntry.files ?? [];
      const verifications = await Promise.all(
        filesToVerify.map((file) =>
          verifyStashedAttachmentUpload({ environmentId, attachmentId: file.attachmentId }),
        ),
      );
      const expiredFiles = filesToVerify.filter(
        (_, index) => verifications[index]?.status === "missing",
      );
      if (
        isRevertingCheckpoint() ||
        currentEnvironment() !== environmentId ||
        !isComposerDraftTargetOpen(composerTargetKey(composerDraftTarget)) ||
        refuseRestoreDuringQuestion(menuEntry)
      ) {
        return;
      }
      if (expiredFiles.length > 0) {
        toastManager.add({
          type: "warning",
          title: m(msg("Some stashed files expired")),
          description: m(
            msg`${{ names: expiredFiles.map((file) => file.name).join(", ") }}: click the card to re-attach expired files before sending.`,
          ),
        });
        return;
      }
      const liveEntry = usePromptStashStore
        .getState()
        .entries.find((candidate) => candidate.id === menuEntry.id);
      if (!liveEntry || liveEntry.pendingImageCount) {
        if (liveEntry?.pendingImageCount) {
          toastManager.add({
            type: "info",
            title: m(msg("Restore this prompt once its images are saved.")),
          });
        }
        return;
      }

      const payload = buildStashedEntrySendPayload({
        entry: liveEntry,
        environmentId,
        threadId: routeThreadRef.threadId,
        linkedEnvironments,
      });
      closeStashMenu();

      const dispatched = onDirectSendStashEntry({
        entry: liveEntry,
        payload,
        onAccepted: () => {
          const { durable } = takeStashEntry(liveEntry.id);
          if (!durable) {
            toastManager.add({
              type: "warning",
              title: m(msg("Sent prompt may reappear in the stash")),
              description: m(
                msg(
                  "Browser storage rejected the update, so this entry could still be there after a reload.",
                ),
              ),
              data: { hideCopyButton: true },
            });
          }
        },
        onFailure: () => {
          stashEntryToQueue(liveEntry);
        },
      });
      if (!dispatched) {
        for (const image of payload.images) {
          if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
        }
      }
    };
    await runDirectSend().finally(() => {
      entryActionInFlightRef.current.delete(menuEntry.id);
    });
  };
  const sendStashEntryStable = useStableCallback(sendStashEntry);

  const deleteStashEntry = (entry: PromptStashEntry) => {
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
    const prepared = prepareCurrentDraftForStash("stash");
    if (prepared.status === "blocked") return;
    if (prepared.status === "empty") {
      const entries = selectThreadStashEntries(
        usePromptStashStore.getState().entries,
        stashScopeKey,
      );
      const entry = entries.length === 1 ? entries[0] : undefined;
      if (entry && !entry.pendingImageCount) {
        await restoreStashEntry(entry);
      } else {
        toggleOpen();
      }
      return;
    }
    // Deduplicate the snapshot while encoding, not all stashes: new drafts or
    // thread switches must still be able to create their own entries.
    if (stashInFlightRef.current.has(prepared.snapshotKey)) return;
    stashInFlightRef.current.add(prepared.snapshotKey);

    const stashAndEncode = async () => {
      // Ordering matters in both directions: writing before clearing means a
      // crash or closed tab mid-encode still leaves the prompt recoverable,
      // while clearing before the async image work means edits typed during
      // encoding are not wiped.
      const { full, written, durable } = stashEntryToQueue(prepared.entry);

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

      if (prepared.movedQueuedMessage) {
        // Written before the cancel so a failed write leaves the message queued; a refused
        // cancel takes the entry back out.
        const moved = await prepared.movedQueuedMessage.onMovedToStash({
          unstash: () => takeStashEntry(prepared.entry.id),
          clearComposer: () =>
            clearFrontComposerDraft(
              prepared.stashTarget,
              prepared.images,
              prepared.reviewCommentIds,
              prepared.previewAnnotationIds,
            ),
        });
        if (!moved) return;
      } else {
        clearFrontComposerDraft(
          prepared.stashTarget,
          prepared.images,
          prepared.reviewCommentIds,
          prepared.previewAnnotationIds,
        );
      }
      pulseStashBadge();

      await encodeAndFinalizeStashedImages(prepared.entry.id, prepared.images, durable);
    };
    await stashAndEncode().finally(() => stashInFlightRef.current.delete(prepared.snapshotKey));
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the capture-phase stash shortcut with the command registry while the composer is mounted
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
    stashCurrentPromptStable,
    restoreStashEntryStable,
    sendStashEntryStable,
    deleteStashEntryStable,
    toggleStashMenuStable,
  };
}
