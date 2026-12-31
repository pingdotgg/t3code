import { useMessages, msg } from "gt-react";

import { getFormattingLocale } from "~/i18n/runtime";
import type { ChatComposerProps } from "./ChatComposer";
import {
  type ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import {
  type ComposerContextReference,
  firstLaterAttachmentPosition,
  stripInlineContextReferences,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
  composerFileDedupKey,
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import type { PendingUserInputProgress } from "../../pendingUserInput";
import type { ComposerAttachmentInsertion } from "@t3tools/client-runtime/composer-editor/attachment-insertion";
import { type PendingUserInput } from "../../session-logic";
import {
  changeQuestionAttachmentPreparation,
  holdQuestionAttachmentPreparation,
} from "../../questionAttachments";
import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  composerFilesHaveSameBytes,
  composerImageSourceKey,
  linkFilesWithSameBytes,
  readComposerImageBytes,
  normalizeComposerImageFileMimeType,
  rememberComposerImageSource,
} from "./composerAttachmentFiles";
import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
  fileAttachmentTooLargeMessage,
  formatAttachmentSize,
  uploadTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import { fileContextReference, imageContextReference } from "~/lib/composerContextRecords";
import { isMacPlatform, randomUUID } from "~/lib/utils";
import type { IndirectUploadRoute } from "@t3tools/client-runtime/connection";
import {
  nextPastedTextFileName,
  pastedTextDisposition,
  wouldTextPasteExceedLimit,
} from "@t3tools/client-runtime/text-paste";
import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import {
  inheritComposerImageThumbnail,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  prepareImageForAttachment,
} from "../../lib/imageCompression";
import { toastManager } from "../ui/toast";
import type { RefObject } from "react";
import { serializeComposerImages } from "./composerImagePersistence";
import { pendingDraftWork } from "./pendingDraftWork";
import {
  addPreparingComposerImages,
  getPreparingComposerImages,
  isPreparingComposerImage,
  joinPreparedImagesToDraft,
  movedPreparingImageThread,
  removePreparingComposerImages,
} from "./preparingComposerImages";

export interface LocalFilePathFallbackEntry {
  readonly path: string;
  readonly fallbackError: string;
  /** Set when the path only saves a copy: the file uploads if its path cannot be used. */
  readonly file?: File;
}

/**
 * Takes files into the draft: validates and reserves slots, compresses images, inserts
 * their inline chips, folds large pastes into text attachments, and confirms removing a referenced image.
 */
export function useComposerAttachmentIntake(input: {
  /** Another command has the Paste as Text keys, so the large-paste toast must not suggest them. */
  readonly isPasteAsTextShortcutTaken: () => boolean;
  readonly activeThreadId: ChatComposerProps["activeThreadId"];
  readonly activePendingProgress: PendingUserInputProgress | null;
  readonly activePendingIsResponding: boolean;
  readonly pendingUserInputs: ReadonlyArray<PendingUserInput>;
  readonly supportsQuestionAttachments: boolean;
  readonly isLiteralPendingAnswer: boolean;
  readonly projectSelectionRequired: boolean;
  readonly questionAttachmentTarget: DraftId | null;
  readonly attachmentTargetKey: string;
  readonly attachmentDraftTarget: ChatComposerProps["composerDraftTarget"];
  /** The message's own draft, which takes a question's attachments when an option replaces them. */
  readonly composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly fileStagingLimit: number | null;
  readonly indirectUploadRoute: IndirectUploadRoute | null;
  /** Attachments the message keeps outside the draft, such as a queued message's while it is edited. */
  readonly existingAttachmentNames?: ReadonlyArray<string> | undefined;
  readonly promptRef: ChatComposerProps["promptRef"];
  readonly composerImagesRef: ChatComposerProps["composerImagesRef"];
  readonly composerFilesRef: ChatComposerProps["composerFilesRef"];
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly isRevertingCheckpointRef: RefObject<boolean>;
  readonly setThreadError: ChatComposerProps["setThreadError"];
  readonly countReservedAttachments: () => number;
  readonly addComposerImage: (
    image: ComposerImageAttachment,
    addition?: AttachmentAddition,
  ) => string[];
  readonly addComposerImagesToDraft: (
    images: ComposerImageAttachment[],
    addition?: AttachmentAddition,
  ) => string[];
  /** Added ids get inline chips; committed ids also count files that replaced reattach markers. */
  readonly addComposerFilesToDraft: (
    files: ComposerFileAttachment[],
    options?: { readonly allowDuplicates?: boolean; readonly addition?: AttachmentAddition },
  ) => {
    readonly addedIds: ReadonlyArray<string>;
    readonly committedIds: ReadonlyArray<string>;
  };
  readonly removeComposerImageFromDraft: (imageId: string) => void;
  readonly insertAttachmentReferences: (
    references: ReadonlyArray<ComposerContextReference>,
    selection?: { start: number; end: number; keepsCaret?: boolean },
    pendingInsertion?: ComposerAttachmentInsertion,
    focus?: boolean,
  ) => boolean;
  /** `replacesUpload` asks for a path only where the backend is known to share this disk. */
  readonly createLocalFileFallbackPathResolver?: () =>
    | ((file: File, replacesUpload: boolean) => string | null)
    | null;
  readonly insertLocalFileFallbackPaths?: (
    entries: ReadonlyArray<LocalFilePathFallbackEntry>,
    options: {
      readonly originTargetKey: string;
      readonly selection?: { start: number; end: number };
      readonly focus?: boolean;
    },
  ) => Promise<{
    readonly insertedCount: number;
    readonly failedEntries: ReadonlyArray<LocalFilePathFallbackEntry>;
    /** The editor moved to another draft before the paths could go in. */
    readonly draftLeft?: boolean;
  }>;
}) {
  const m = useMessages();
  const {
    isPasteAsTextShortcutTaken,
    activeThreadId,
    activePendingProgress,
    activePendingIsResponding,
    pendingUserInputs,
    supportsQuestionAttachments,
    isLiteralPendingAnswer,
    projectSelectionRequired,
    questionAttachmentTarget,
    attachmentTargetKey,
    attachmentDraftTarget,
    composerDraftTarget,
    fileStagingLimit,
    indirectUploadRoute,
    existingAttachmentNames,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerEditorRef,
    isRevertingCheckpointRef,
    setThreadError,
    countReservedAttachments,
    addComposerImage,
    addComposerImagesToDraft,
    addComposerFilesToDraft,
    removeComposerImageFromDraft,
    insertAttachmentReferences,
    createLocalFileFallbackPathResolver,
    insertLocalFileFallbackPaths,
  } = input;
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);

  const stageAddition = async (
    addition: AttachmentAddition,
    files: File[],
    options?: {
      readonly source?: ChatFileAttachment["source"];
      readonly selection?: { start: number; end: number } | undefined;
      readonly skipImageInlineChip?: boolean;
      readonly focus?: boolean;
      /** Opened by a caller whose own preparation (a recording, a file read) came first. */
      readonly addition?: AttachmentAddition;
    },
  ): Promise<{ readonly inserted: boolean; readonly staged: number }> => {
    const notStaged = { inserted: false, staged: 0 };
    if (!activeThreadId || files.length === 0 || isRevertingCheckpointRef.current) return notStaged;
    if (
      pendingUserInputs.length > 0 &&
      (!supportsQuestionAttachments ||
        activePendingProgress?.activeQuestion?.allowCustomAnswer === false ||
        activePendingIsResponding)
    ) {
      toastManager.add({
        type: "error",
        title: m(msg("This question cannot accept attachments.")),
      });
      return notStaged;
    }
    // Captured before the awaits below: the user may switch threads while a
    // large image is being compressed, and the attachments and errors belong
    // to the thread the paste happened in.
    const threadId = activeThreadId;
    const imageAttachmentsGetChips =
      !options?.skipImageInlineChip &&
      (options?.selection !== undefined ||
        pendingUserInputs.length > 0 ||
        projectSelectionRequired ||
        stripInlineContextReferences(promptRef.current).trim().length > 0);

    // Validation happens synchronously so concurrent pastes see each other:
    // accepted files reserve their attachment slots (as preparing images)
    // before the first await, keeping the total under the limit.
    let reservedCount = countReservedAttachments();
    // A pick that matches a needs-reattach marker replaces it in the draft, so
    // it must not consume a slot; a draft full of markers would otherwise hit
    // the capacity error before the replacement path could run.
    const reattachMarkers = composerFilesRef.current.filter(composerFileNeedsReattach);
    const replacedReattachMarkerIds = new Set<string>();
    const localPathFallbacks: LocalFilePathFallbackEntry[] = [];
    let resolveFallbackPath:
      | ((file: File, replacesUpload: boolean) => string | null)
      | null
      | undefined;
    const acceptedImages: File[] = [];
    const acceptedFiles: ComposerFileAttachment[] = [];
    let error: string | null = null;
    const attachmentLimitError = m(
      msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
    );
    // Where each attachment sat in the selection, by id.
    const selectionIndexes = new Map<string, number>();
    const fileAttachment = (file: File): ComposerFileAttachment => {
      const mimeType = composerFileAttachmentMimeType(file);
      const attachmentFile =
        file.type === mimeType
          ? file
          : new File([file], file.name, { type: mimeType, lastModified: file.lastModified });
      const id = randomUUID();
      selectionIndexes.set(id, files.indexOf(file));
      return {
        type: "file",
        id,
        name: attachmentFile.name.trim() ? attachmentFile.name : "file",
        mimeType,
        sizeBytes: attachmentFile.size,
        file: attachmentFile,
        ...(options?.source ? { source: options.source } : {}),
      };
    };
    for (const file of files) {
      const attachmentKind = classifyComposerAttachmentFile(file);
      const fileMimeType =
        attachmentKind === "file" ? composerFileAttachmentMimeType(file) : file.type;
      // Rejected before it reserves a slot that a readable image later in the batch needs.
      if (attachmentKind === "image" && file.size === 0) {
        error = m(msg`'${{ name: file.name }}' could not be read as an image.`);
        continue;
      }
      const normalizedImage =
        attachmentKind === "image" ? normalizeComposerImageFileMimeType(file) : null;
      const unstageableError =
        attachmentKind === "file" && fileStagingLimit === null
          ? m(msg("This server does not support file attachments."))
          : attachmentKind === "file" && fileStagingLimit !== null && file.size > fileStagingLimit
            ? uploadTooLargeMessage(
                { name: file.name, sizeBytes: file.size },
                fileStagingLimit,
                indirectUploadRoute,
                m,
              )
            : attachmentKind === "unsupported-image"
              ? m(
                  msg`'${{ name: file.name }}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`,
                )
              : normalizedImage !== null && file.size > MAX_COMPRESSIBLE_SOURCE_BYTES
                ? m(msg`'${{ name: file.name }}' is too large to attach, even after compression.`)
                : null;
      const matchingReattachMarker =
        attachmentKind === "file"
          ? reattachMarkers.find(
              (marker) =>
                !replacedReattachMarkerIds.has(marker.id) &&
                composerFileMatchesReattachMarker(marker, {
                  name: file.name.trim() ? file.name : "file",
                  mimeType: fileMimeType,
                  sizeBytes: file.size,
                }),
            )
          : undefined;
      let localFallbackPath: string | null = null;
      // A direct route would upload a file past the usual cap; its path avoids the copy. A pick
      // that restores a needs-reattach marker uploads, or the marker would stay broken.
      const fallbackError =
        unstageableError ??
        (attachmentKind === "file" &&
        file.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES &&
        !matchingReattachMarker
          ? fileAttachmentTooLargeMessage(file.name, PROVIDER_SEND_TURN_MAX_FILE_BYTES, m)
          : null);
      if (fallbackError !== null && insertLocalFileFallbackPaths && file.size > 0) {
        if (resolveFallbackPath === undefined) {
          resolveFallbackPath = createLocalFileFallbackPathResolver?.() ?? null;
        }
        localFallbackPath = resolveFallbackPath?.(file, unstageableError === null) ?? null;
      }
      if (localFallbackPath !== null && fallbackError !== null) {
        localPathFallbacks.push({
          path: localFallbackPath,
          fallbackError,
          ...(unstageableError === null ? { file } : {}),
        });
        continue;
      }
      if (matchingReattachMarker) {
        replacedReattachMarkerIds.add(matchingReattachMarker.id);
      }
      if (!matchingReattachMarker && reservedCount >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        error = attachmentLimitError;
        continue;
      }
      if (attachmentKind !== "file" && unstageableError !== null) {
        error = unstageableError;
        continue;
      }
      if (normalizedImage !== null) {
        acceptedImages.push(normalizedImage);
      } else {
        if (fileStagingLimit === null) {
          error = unstageableError;
          continue;
        }
        if (file.size <= 0) {
          error = m(msg`'${{ name: file.name }}' is empty or could not be read.`);
          continue;
        }
        if (file.size > fileStagingLimit) {
          error = unstageableError;
          continue;
        }
        acceptedFiles.push(fileAttachment(file));
      }
      if (!matchingReattachMarker) {
        reservedCount += 1;
      }
    }
    setThreadError(threadId, error);
    let insertedAny = false;
    let stagedCount = 0;
    const selectionAddedIds: string[] = [];
    // An option or Stop moves these to the message at once, where a repeat must not take a slot.
    // Read in the background: neither the answer nor the option waits for it.
    const linkQuestionFiles = (stored: ReadonlyArray<ComposerFileAttachment>) => {
      const drafts = Object.values(useComposerDraftStore.getState().draftsByThreadKey);
      for (const { id, file, ...metadata } of stored) {
        if (file === null) continue;
        const key = composerFileDedupKey(metadata);
        const lookalikes = drafts.flatMap((draft) =>
          draft.files.flatMap((held) =>
            held.id !== id && held.file !== null && composerFileDedupKey(held) === key
              ? [held.file]
              : [],
          ),
        );
        void linkFilesWithSameBytes(file, lookalikes);
      }
    };
    const storeFiles = (
      batch: ComposerFileAttachment[],
      addOptions: { readonly allowDuplicates?: boolean; readonly addition: AttachmentAddition },
    ) => {
      const { addedIds, committedIds } = addComposerFilesToDraft(batch, addOptions);
      stagedCount += committedIds.length;
      selectionAddedIds.push(...addedIds);
      const storedIds = new Set(addedIds);
      const storedFiles = batch.filter((file) => storedIds.has(file.id));
      if (questionAttachmentTarget) linkQuestionFiles(storedFiles);
      return storedFiles;
    };
    const insertFileReferences = (
      storedFiles: ComposerFileAttachment[],
      later: ReadonlySet<string>,
      selection?: { start: number; end: number },
    ) => {
      if (storedFiles.length > 0) {
        const before = firstLaterAttachmentPosition(promptRef.current, later);
        insertedAny =
          insertAttachmentReferences(
            storedFiles.map(fileContextReference),
            before === undefined ? selection : { start: before, end: before, keepsCaret: true },
            undefined,
            options?.focus,
          ) || insertedAny;
      }
    };
    // The rest of the selection is already in the draft, so each file goes ahead of what followed
    // it. Files with the same place are stored together.
    const addLateFiles = (
      batch: ComposerFileAttachment[],
      lateOptions: {
        readonly allowDuplicates?: boolean;
        readonly selection?: { start: number; end: number } | undefined;
        readonly insertChips: boolean;
      },
    ) => {
      const groups: { later: Set<string>; files: ComposerFileAttachment[] }[] = [];
      for (const file of batch) {
        const index = selectionIndexes.get(file.id) ?? files.length;
        const following = selectionAddedIds.filter(
          (id) => (selectionIndexes.get(id) ?? files.length) > index,
        );
        const later = new Set([...addition.later, ...following]);
        const group = groups.at(-1);
        if (group?.later.size === later.size) group.files.push(file);
        else groups.push({ later, files: [file] });
      }
      return groups.flatMap((group) => {
        const storedFiles = storeFiles(group.files, {
          ...(lateOptions.allowDuplicates ? { allowDuplicates: true } : {}),
          addition: { ...addition, later: group.later },
        });
        if (lateOptions.insertChips) {
          insertFileReferences(storedFiles, group.later, lateOptions.selection);
        }
        return storedFiles;
      });
    };
    if (acceptedFiles.length > 0) {
      const storedFiles = storeFiles(acceptedFiles, { addition });
      insertFileReferences(storedFiles, addition.later, options?.selection);
      if (options?.source?._tag === "pasted-text" && storedFiles.length > 0) {
        const attached = storedFiles[0]!;
        const size = formatAttachmentSize(attached.sizeBytes, m, getFormattingLocale());
        toastManager.add({
          type: "info",
          title: m(msg`Large paste attached as ${{ name: attached.name }}`),
          description: isPasteAsTextShortcutTaken()
            ? size
            : m(
                msg`${{ size }} · Use ${{ shortcut: isMacPlatform(navigator.platform) ? "⌘⇧V" : "Ctrl+Shift+V" }} to keep a large paste inline.`,
              ),
          data: { hideCopyButton: true },
        });
      }
    }
    // The draft drops a file whose name, type and size match one it holds. Only those files are
    // read, so an edited copy is kept and a byte-for-byte repeat is still dropped.
    const heldFiles = getComposerDraft(attachmentDraftTarget)?.files ?? [];
    const heldFileIds = new Set(heldFiles.map((f) => f.id));
    const heldDedupKeys = new Set(heldFiles.map(composerFileDedupKey));
    const repeatedFiles = acceptedFiles.filter(
      (file) => !heldFileIds.has(file.id) && heldDedupKeys.has(composerFileDedupKey(file)),
    );
    // Claimed while the fallbacks still run, so a waiting send cannot slip in between them.
    const keepDistinctFiles = async (fallbacks: Promise<void>) => {
      if (repeatedFiles.length === 0) return fallbacks;
      const question = questionAttachmentTarget
        ? holdQuestionAttachmentPreparation(questionAttachmentTarget)
        : null;
      await pendingDraftWork
        .stageAttachment(attachmentTargetKey, async () => {
          await fallbacks;
          let storedAll = true;
          for (const file of repeatedFiles) {
            // Another paste can add a match during a read, so read until none is left unread.
            const compared = new Set<string>();
            const nextHeld = () =>
              getComposerDraft(attachmentDraftTarget)?.files.find(
                (held) =>
                  !compared.has(held.id) &&
                  composerFileDedupKey(held) === composerFileDedupKey(file),
              );
            let held = nextHeld();
            let drop = false;
            while (held && !drop) {
              compared.add(held.id);
              // A file restored after a reload has no bytes to compare, so it never counts as a repeat.
              drop =
                held.file !== null &&
                file.file !== null &&
                (await composerFilesHaveSameBytes(held.file, file.file));
              held = nextHeld();
            }
            if (drop) continue;
            // An option picked during the read moved the question's attachments to the message.
            if (question && !question.owns()) {
              useComposerDraftStore.getState().addFiles(composerDraftTarget, [file], {
                allowDuplicates: true,
                appendReference: true,
                addition,
                onCapacityExceeded: () => setThreadError(threadId, attachmentLimitError),
              });
              continue;
            }
            // Another paste may have taken the last slot during the read.
            if (addLateFiles([file], { allowDuplicates: true, insertChips: true }).length === 0) {
              setThreadError(threadId, attachmentLimitError);
              storedAll = false;
            }
          }
          return storedAll;
        })
        .finally(() => question?.release());
    };

    const applyLocalPathFallbacks = async () => {
      if (localPathFallbacks.length === 0 || !insertLocalFileFallbackPaths) return;
      // A failed path conversion may still stage its file. Keep send waiting through both steps.
      const stagedBefore = stagedCount;
      await pendingDraftWork.stageAttachment(attachmentTargetKey, async () => {
        const selection = insertedAny ? undefined : options?.selection;
        const promptBeforeInsert = promptRef.current;
        const fallbackResult = await insertLocalFileFallbackPaths(localPathFallbacks, {
          originTargetKey: attachmentTargetKey,
          ...(selection === undefined ? {} : { selection }),
          ...(options?.focus === undefined ? {} : { focus: options.focus }),
        }).catch(() => ({ insertedCount: 0, failedEntries: localPathFallbacks, draftLeft: false }));
        if (fallbackResult.insertedCount > 0) {
          insertedAny = true;
          stagedCount += fallbackResult.insertedCount;
        }
        // A question that was left may be answered by now, so it takes no late file.
        if (fallbackResult.draftLeft && questionAttachmentTarget) return false;
        // A path that could not be used, such as one in another WSL distro, leaves its file to
        // upload. Slots are counted now: a path took none, and the draft may have changed.
        const uploads: ComposerFileAttachment[] = [];
        let failure: string | undefined;
        let reservedNow = countReservedAttachments();
        for (const entry of fallbackResult.failedEntries) {
          if (!entry.file) {
            failure = entry.fallbackError;
          } else if (reservedNow >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
            failure = attachmentLimitError;
          } else {
            reservedNow += 1;
            uploads.push(fileAttachment(entry.file));
          }
        }
        if (uploads.length > 0 && fallbackResult.draftLeft) {
          // The draft store appends the chips to this draft's own prompt. The editor shows
          // another draft, so nothing is inserted there.
          addLateFiles(uploads, { insertChips: false });
        } else if (uploads.length > 0) {
          // The paste-time range is stale once the prompt changed during path conversion.
          addLateFiles(uploads, {
            selection:
              insertedAny || promptRef.current !== promptBeforeInsert ? undefined : selection,
            insertChips: true,
          });
        }
        if (failure !== undefined) {
          setThreadError(threadId, failure);
        }
        return stagedCount - stagedBefore === localPathFallbacks.length;
      });
    };
    if (acceptedImages.length === 0) {
      await keepDistinctFiles(applyLocalPathFallbacks());
      return { inserted: insertedAny, staged: stagedCount };
    }

    // The store drops a repeated image only after compressing it, so a likely repeat prepares
    // without a tile instead of flashing one. Only the store decides it is a duplicate.
    const imageSourceKeys = new Set(
      [...composerImagesRef.current, ...getPreparingComposerImages(attachmentTargetKey)].map(
        (image) => composerImageSourceKey(image.file),
      ),
    );
    // The draft image reuses its placeholder's id and thumbnail so the strip tile stays exactly
    // as it is when the compressed file replaces it.
    const preparingImages = acceptedImages.map((file) => {
      const sourceKey = composerImageSourceKey(file);
      const hidden = imageSourceKeys.has(sourceKey);
      imageSourceKeys.add(sourceKey);
      return {
        id: randomUUID(),
        name: file.name.trim() ? file.name : "image",
        file,
        hidden,
        addition,
      };
    });
    addPreparingComposerImages(attachmentTargetKey, preparingImages);
    if (questionAttachmentTarget)
      changeQuestionAttachmentPreparation(questionAttachmentTarget, acceptedImages.length);
    // Capture before awaiting WSL path conversion so a failed conversion keeps the paste-time range,
    // and drop it if a fallback insert mutates promptRef before the editor flushes.
    let pendingInsertion =
      imageAttachmentsGetChips && !insertedAny
        ? composerEditorRef.current?.captureAttachmentInsertion()
        : undefined;
    await keepDistinctFiles(applyLocalPathFallbacks());
    if (insertedAny) {
      pendingInsertion?.dispose();
      pendingInsertion = undefined;
    }

    const compressed: { id: string; file: File }[] = [];
    // Keyed by image so a failure whose tile was removed (even mid-compression) is not reported.
    const compressionErrors = new Map<string, string>();
    for (const image of preparingImages) {
      const { id, file } = image;
      const movedThread = movedPreparingImageThread(image);
      // Removed from the strip while an earlier image was compressing.
      if (
        !isPreparingComposerImage(
          movedThread ? composerTargetKey(movedThread) : attachmentTargetKey,
          id,
        )
      )
        continue;
      // A rejection must still reach the cleanup below: a leaked
      // placeholder would block sending from this draft for good.
      const result = await prepareImageForAttachment(file, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
        resize: readResizeImageAttachments(),
      }).catch(() => ({ ok: false, reason: "unreadable" }) as const);
      if (!result.ok) {
        compressionErrors.set(
          id,
          result.reason === "unreadable"
            ? m(msg`'${{ name: file.name }}' could not be read as an image.`)
            : m(msg`'${{ name: file.name }}' is too large to attach, even after compression.`),
        );
        continue;
      }
      await inheritComposerImageThumbnail(file, result.file);
      await readComposerImageBytes(result.file);
      rememberComposerImageSource(file, result.file);
      compressed.push({ id, file: result.file });
    }
    // Inserting into an open composition duplicates its text. The limit is for Android, which can keep
    // a word composing while idle and would block a held send.
    if (
      imageAttachmentsGetChips &&
      compressed.some(({ id }) => isPreparingComposerImage(attachmentTargetKey, id))
    )
      await composerEditorRef.current?.waitForComposition(
        AbortSignal.timeout(10_000),
        attachmentTargetKey,
      );
    pendingInsertion?.dispose();
    const movedThread = preparingImages.map(movedPreparingImageThread).find(Boolean);
    const completionTargetKey = movedThread ? composerTargetKey(movedThread) : attachmentTargetKey;
    const nextImages: ComposerImageAttachment[] = compressed
      .filter(({ id }) => isPreparingComposerImage(completionTargetKey, id))
      .map(({ id, file }) => ({
        type: "image",
        id,
        name: file.name.trim() ? file.name : "image",
        mimeType: file.type,
        sizeBytes: file.size,
        previewUrl: URL.createObjectURL(file),
        file,
      }));
    const unrestoredImageNames: string[] = [];
    const draftStore = useComposerDraftStore.getState();
    const storedImageIds = joinPreparedImagesToDraft(
      () =>
        new Set(
          movedThread
            ? draftStore.addImages(movedThread, nextImages, {
                onCapacityExceeded: (image) => unrestoredImageNames.push(image.name),
                addition,
              })
            : nextImages.length === 1 && nextImages[0]
              ? addComposerImage(nextImages[0], addition)
              : nextImages.length > 1
                ? addComposerImagesToDraft(nextImages, addition)
                : [],
        ),
    );
    const completionErrors = [...compressionErrors]
      .filter(([id]) => isPreparingComposerImage(completionTargetKey, id))
      .map(([, message]) => message)
      .slice(-1);
    // Keep the placeholders until the draft decides whether the recovered images fit,
    // so a held send can be cancelled before the last placeholder disappears.
    const stillPreparingIds = removePreparingComposerImages(
      completionTargetKey,
      new Set(preparingImages.map((image) => image.id)),
      { cancelSubmission: completionErrors.length > 0 || unrestoredImageNames.length > 0 },
    );
    if (questionAttachmentTarget && !movedThread)
      changeQuestionAttachmentPreparation(questionAttachmentTarget, -stillPreparingIds.size);
    const storedImages = nextImages.filter((image) => storedImageIds.has(image.id));
    stagedCount += storedImages.length;
    // The draft may be gone by now; revoking a URL the store already revoked is harmless.
    for (const image of nextImages) {
      if (!storedImageIds.has(image.id)) URL.revokeObjectURL(image.previewUrl);
    }
    if (storedImages.length > 0 && imageAttachmentsGetChips && !movedThread) {
      insertedAny =
        joinPreparedImagesToDraft(() =>
          insertAttachmentReferences(
            storedImages.map(imageContextReference),
            undefined,
            pendingInsertion,
            options?.focus,
          ),
        ) || insertedAny;
    }
    // Only failures are reported here. Success must not pass `null`: by
    // now other work (a failed send, an overlapping paste) may have set a
    // thread error this call knows nothing about, and clearing it would
    // swallow that message.
    if (unrestoredImageNames.length > 0) {
      completionErrors.push(
        m(
          msg`${{ names: unrestoredImageNames.join(", ") }} could not be restored: the composer is at its ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}-attachment limit.`,
        ),
      );
    }
    if (completionErrors.length > 0) {
      setThreadError(threadId, completionErrors.join("\n"));
    }
    if (movedThread && storedImages.length > 0) {
      const serialized = await serializeComposerImages(storedImages, []);
      await draftStore.appendPersistedAttachments(movedThread, storedImages, serialized);
    }
    return { inserted: insertedAny, staged: stagedCount };
  };

  const pastedTextFile = (text: BlobPart) =>
    new File(
      [text],
      // The store, unlike composerFilesRef, already holds a paste folded earlier in this tick.
      nextPastedTextFileName([
        ...(existingAttachmentNames ?? []),
        ...(getComposerDraft(attachmentDraftTarget)?.files ?? []).map((file) => file.name),
      ]),
      { type: "text/plain;charset=utf-8" },
    );

  // A chip inserted into an open composition repeats its text. Images wait after compressing instead.
  const stageAfterComposition: typeof stageAddition = async (addition, files, options) => {
    const composed = files.some((file) => classifyComposerAttachmentFile(file) === "file")
      ? composerEditorRef.current?.waitForComposition(
          AbortSignal.timeout(10_000),
          attachmentTargetKey,
        )
      : undefined;
    if (!composed) return stageAddition(addition, files, options);
    let result = { inserted: false, staged: 0 };
    await pendingDraftWork.stageAttachment(attachmentTargetKey, async () => {
      await composed;
      // Another large paste may have taken the name during the wait.
      const named =
        options?.source?._tag === "pasted-text" ? files.map((file) => pastedTextFile(file)) : files;
      // The commit moved the text, so the chip goes to the caret instead of the paste-time range.
      result = await stageAddition(addition, named, { ...options, selection: undefined });
      return result.staged > 0;
    });
    return result;
  };

  /** Resolves with whether inline references were inserted and how many attachments the draft took. */
  const stageComposerAttachments = (
    files: File[],
    options?: Parameters<typeof stageAddition>[2],
  ): ReturnType<typeof stageAddition> => {
    if (options?.addition) return stageAfterComposition(options.addition, files, options);
    // Opened in the tick the user added them, so whatever joins the draft while these compress
    // or are read goes behind them. A .finally() call: the React Compiler cannot compile try/finally.
    const addition = beginAttachmentAddition();
    return stageAfterComposition(addition, files, options).finally(() =>
      endAttachmentAddition(addition),
    );
  };

  const addComposerAttachments = async (
    files: File[],
    options?: Parameters<typeof stageComposerAttachments>[1],
  ): Promise<boolean> => (await stageComposerAttachments(files, options)).inserted;

  const removeComposerImage = (imageId: string) => {
    if (
      removePreparingComposerImages(attachmentTargetKey, new Set([imageId]), {
        cancelSubmission: true,
      }).size > 0
    ) {
      // Its compression finishes in the background and is dropped.
      if (questionAttachmentTarget)
        changeQuestionAttachmentPreparation(questionAttachmentTarget, -1);
      return;
    }
    removeComposerImageFromDraft(imageId);
  };

  const foldPastedText = (
    plainText: string,
    bypassAutoAttachment: boolean,
    selectionOverride?: { start: number; end: number },
  ): boolean => {
    if (isLiteralPendingAnswer) return false;
    const questionCanAttach =
      pendingUserInputs.length === 0 ||
      (supportsQuestionAttachments &&
        activePendingProgress?.activeQuestion?.allowCustomAnswer !== false &&
        !activePendingIsResponding);
    const hasAttachmentSlot = countReservedAttachments() < PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
    const selection = selectionOverride ?? composerEditorRef.current?.readSelectionRange();
    const wouldExceedInputLimit = wouldTextPasteExceedLimit({
      valueLength: promptRef.current.length,
      selection: selection ?? { start: 0, end: 0 },
      textLength: plainText.length,
      maxLength: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
    });
    const shouldFold =
      pastedTextDisposition({
        text: plainText,
        bypassAutoAttachment,
        wouldExceedInputLimit,
        canAttach: true,
      }) === "attachment";
    if (!shouldFold) {
      return false;
    }

    const canStageAttachment =
      Boolean(activeThreadId) &&
      !isRevertingCheckpointRef.current &&
      questionCanAttach &&
      hasAttachmentSlot;
    if (!canStageAttachment || fileStagingLimit === null) {
      if (!wouldExceedInputLimit) {
        return false;
      }
      toastManager.add({
        type: "error",
        title: m(msg("Pasted text is too large for this message")),
        description: m(msg("Remove some text or an attachment, then paste again.")),
        data: { hideCopyButton: true },
      });
      return true;
    }

    const foldedFile = pastedTextFile(plainText);
    if (foldedFile.size > fileStagingLimit) {
      if (!wouldExceedInputLimit) return false;
      toastManager.add({
        type: "error",
        title: m(msg("Pasted text is too large to attach")),
        description: m(msg("Reduce the clipboard contents or save a smaller excerpt as a file.")),
        data: { hideCopyButton: true },
      });
      return true;
    }

    void addComposerAttachments([foldedFile], {
      source: { _tag: "pasted-text" },
      ...(selection ? { selection } : {}),
    });
    return true;
  };

  return {
    addComposerAttachments,
    stageComposerAttachments,
    removeComposerImage,
    foldPastedText,
  };
}
