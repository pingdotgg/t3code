import { useMessages, msg } from "gt-react";

import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type { RefObject } from "react";
import type { ChatComposerProps } from "./ChatComposer";
import {
  type ChatAttachment,
  type ComposerContextClipboardFragment,
  type ComposerContextRecord,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
  composerFileDedupKey,
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  terminalContextDedupKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { type PendingUserInput } from "../../session-logic";
import {
  imageContextReference,
  asKnownContextRecord,
  composerContextImportLookupIds,
  isSameComposerContextPayload,
  previewAnnotationContextId,
  previewAnnotationContextRecord,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentContextRecord,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextRecord,
  terminalContextReference,
} from "~/lib/composerContextRecords";
import { assetEnvironment } from "~/state/assets";
import { copiedComposerAttachmentFile } from "~/lib/copiedComposerAttachments";
import {
  countQuestionAttachments,
  holdQuestionAttachmentPreparation,
  questionAttachmentDraftId,
} from "../../questionAttachments";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import { orchestrationEnvironment } from "~/state/orchestration";
import { pendingDraftWork } from "./pendingDraftWork";
import {
  composerFilesHaveSameBytes,
  composerImageDedupKey,
  readComposerImageBytes,
} from "./composerAttachmentFiles";
import { serializeComposerImages } from "./composerImagePersistence";
import { randomUUID } from "~/lib/utils";
import { readPreparedConnection } from "~/state/session";
import { resolveAssetUrl } from "~/assets/assetUrls";
import {
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { toastManager } from "../ui/toast";
import {
  type ComposerDraftContextRecords,
  uploadedContextRecordFromDraft,
} from "../composerContextPresentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { useStableCallback } from "../../hooks/useStableCallback";
import { countPreparingComposerImages, invalidatePendingSubmit } from "./preparingComposerImages";
import {
  type DraftImageChange,
  holdImageForUndo,
  type QueuedAttachmentContextBinding,
  recordImageChangeStep,
} from "./composerContextUndo";
import { getOrCreateEntry } from "@t3tools/client-runtime/composer-editor/draft-history-cache";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { matchRestorableQueuedAttachment } from "./queuedMessageEdit";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";

const isUnreachable = Schema.is(
  Schema.Union([ConnectionTransientError, ConnectionBlockedError, EnvironmentRpcUnavailableError]),
);

async function downloadAttachmentBlob(url: string): Promise<Blob | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    return response.ok ? await response.blob() : null;
  } catch {
    return null;
  }
}

/**
 * Imports copied composer context (terminal output, review comments, annotations, threads,
 * images and files) into the open draft, and counts the attachment slots already spoken for.
 */
export function useComposerContextImport(input: {
  readonly environmentId: EnvironmentId;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly activeThread: ChatComposerProps["activeThread"];
  readonly activeThreadId: ChatComposerProps["activeThreadId"];
  readonly composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly attachmentDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly attachmentTargetKey: string;
  readonly questionAttachmentTarget: DraftId | null;
  readonly pendingUserInputs: ReadonlyArray<PendingUserInput>;
  readonly composerContextRecords: ComposerDraftContextRecords;
  readonly composerImages: ReadonlyArray<ComposerImageAttachment>;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly pendingThreadImportsRef: RefObject<Map<string, number>>;
  readonly addComposerFilesToDraft: (
    files: ComposerFileAttachment[],
    options?: { readonly allowDuplicates?: boolean },
  ) => {
    readonly committedIds: ReadonlyArray<string>;
  };
  readonly removedQueuedAttachments?: ReadonlyArray<QueuedAttachmentContextBinding> | undefined;
  readonly onRestoreQueuedAttachment?: ((attachment: ChatAttachment) => void) | undefined;
}) {
  const m = useStableCallback(useMessages());
  const {
    environmentId,
    linkedEnvironments,
    activeThread,
    activeThreadId,
    composerDraftTarget,
    attachmentDraftTarget,
    attachmentTargetKey,
    questionAttachmentTarget,
    pendingUserInputs,
    composerContextRecords,
    composerImages,
    composerEditorRef,
    pendingThreadImportsRef,
    addComposerFilesToDraft,
    removedQueuedAttachments,
    onRestoreQueuedAttachment,
  } = input;
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const addComposerDraftImages = useComposerDraftStore((store) => store.addImages);
  const addComposerDraftTerminalContexts = useComposerDraftStore(
    (store) => store.addTerminalContexts,
  );
  const addComposerDraftReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const addComposerDraftPreviewAnnotation = useComposerDraftStore(
    (store) => store.addPreviewAnnotation,
  );
  const addComposerDraftThreadContexts = useComposerDraftStore((store) => store.addThreadContexts);
  const addComposerDraftEnvironmentContexts = useComposerDraftStore(
    (store) => store.addEnvironmentContexts,
  );
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  const loadThreadTranscript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const countReservedAttachments = () => {
    const questionRequest = pendingUserInputs[0];
    const otherQuestionKeys =
      questionAttachmentTarget && questionRequest && activeThreadId
        ? questionRequest.questions
            .map((question) =>
              questionAttachmentDraftId(
                environmentId,
                activeThreadId,
                questionRequest.requestId,
                question.id,
              ),
            )
            .filter((key) => key !== questionAttachmentTarget)
        : [];
    const draft = getComposerDraft(attachmentDraftTarget);
    return (
      (draft?.images.length ?? 0) +
      (draft?.files.length ?? 0) +
      countPreparingComposerImages(attachmentTargetKey) +
      (pendingThreadImportsRef.current.get(attachmentTargetKey) ?? 0) +
      countQuestionAttachments(otherQuestionKeys)
    );
  };
  const countReservedAttachmentsStable = useStableCallback(countReservedAttachments);
  const questionThread =
    questionAttachmentTarget && activeThreadId
      ? scopeThreadRef(environmentId, activeThreadId)
      : null;
  const questionRequests = questionThread
    ? environmentThreadDetails.pendingRequestsAtom(questionThread)
    : null;
  const heldFiles = (attachment: Parameters<typeof composerFileDedupKey>[0]) =>
    getComposerDraft(attachmentDraftTarget)?.files.filter(
      (file) =>
        !composerFileNeedsReattach(file) &&
        composerFileDedupKey(file) === composerFileDedupKey(attachment),
    ) ?? [];
  // Name, type and size can match an edited copy; only these prove it is the pasted file.
  const isSameFile = (
    held: ComposerFileAttachment,
    file: File | undefined,
    attachmentId: string,
    sourceEnvironmentId: EnvironmentId,
  ) =>
    (file !== undefined && held.file === file) ||
    (held.uploadedAttachmentId === attachmentId &&
      held.uploadEnvironmentId === sourceEnvironmentId);
  const runAttachmentImport = async (
    record: Extract<ComposerContextRecord, { kind: "image" | "file" }>,
    localId: string,
    sourceEnvironmentId: EnvironmentId,
    questionPreparation: ReturnType<typeof holdQuestionAttachmentPreparation> | null,
    fail: (reason: string) => void,
    step?: DraftImageChange,
  ) => {
    const copiedFile = copiedComposerAttachmentFile(sourceEnvironmentId, record.attachmentId);
    let file = copiedFile;
    if (!file) {
      const sourceConnection = readPreparedConnection(sourceEnvironmentId);
      if (!sourceConnection) {
        fail(m(msg("The environment it came from is not connected.")));
        return;
      }
      const result = await createAssetUrl({
        environmentId: sourceEnvironmentId,
        input: { resource: { _tag: "attachment", attachmentId: record.attachmentId } },
      });
      const url =
        result._tag === "Success"
          ? resolveAssetUrl(sourceConnection.httpBaseUrl, result.value.relativeUrl)
          : null;
      if (!url) {
        const cause = result._tag === "Failure" ? Cause.squash(result.cause) : null;
        fail(
          isUnreachable(cause)
            ? m(msg("The environment it came from is not reachable right now."))
            : m(msg("The original attachment is no longer available.")),
        );
        return;
      }
      const blob = await downloadAttachmentBlob(url);
      if (!blob) {
        fail(m(msg("Downloading it from the source failed.")));
        return;
      }
      file = new File([blob], record.name, { type: record.mimeType || blob.type });
      if (record.kind === "image") await readComposerImageBytes(file);
    }
    const stagedImage: ComposerImageAttachment | null =
      record.kind === "image"
        ? {
            type: "image",
            id: localId,
            name: record.name,
            mimeType: file.type,
            sizeBytes: file.size,
            previewUrl: "",
            file,
            ...(record.source ? { source: record.source } : {}),
          }
        : null;
    const ownsAttachment = () => {
      if (step?.undone) return false;
      // Resolving the question or setting its attachments aside ends the slot this holds.
      if (questionPreparation) return questionPreparation.owns();
      // An annotation can own a screenshot without a separate image chip.
      const draft = getComposerDraft(composerDraftTarget);
      const references = new Set(collectInlineContextIds(draft?.prompt ?? ""));
      return (
        references.has(toKindScopedComposerContextId(record.kind, localId)) ||
        (record.kind === "image" &&
          references.has(previewAnnotationContextId(localId)) &&
          draft?.previewAnnotations.some((annotation) => annotation.id === localId))
      );
    };
    // Undo can take the chip before the bytes arrive; redo then brings both back.
    const leaveForRedo = () => {
      // Clearing the draft since then ended what its undo can bring back.
      const { undoableImages } = getOrCreateEntry(attachmentTargetKey);
      if (stagedImage && step && undoableImages.has(imageContextReference(stagedImage).contextId))
        step.added = [...step.added, holdImageForUndo(attachmentDraftTarget, stagedImage)];
    };
    // A cached copy resolves before the paste inserts its chip; only a download can outlive it.
    if (!copiedFile && !ownsAttachment()) return leaveForRedo();
    // Question cleanup can move an accepted image. Prepare its saved record before publishing it.
    const serialized = stagedImage ? await serializeComposerImages([stagedImage], []) : [];
    if (stagedImage && !ownsAttachment()) return leaveForRedo();
    const metadata = { name: record.name, mimeType: file.type, sizeBytes: file.size };
    const allowDuplicates =
      getComposerDraft(composerDraftTarget)?.previewAnnotations.some(
        (annotation) => annotation.id === localId,
      ) ?? false;
    // The draft would drop a repeat of an attachment it holds; point the chip at that one.
    // A question answer keeps its chips outside the draft prompt, so it keeps the error.
    const candidates =
      questionPreparation || allowDuplicates || stagedImage ? [] : heldFiles(metadata);
    let held: ComposerImageAttachment | ComposerFileAttachment | undefined;
    if (stagedImage && !questionPreparation && !allowDuplicates) {
      held = getComposerDraft(attachmentDraftTarget)?.images.find(
        (image) => composerImageDedupKey(image) === composerImageDedupKey(stagedImage),
      );
    }
    let compared = false;
    for (const candidate of candidates) {
      if (isSameFile(candidate, file, record.attachmentId, sourceEnvironmentId)) {
        held = candidate;
        break;
      }
      if (candidate.file === null) continue;
      compared = true;
      if (await composerFilesHaveSameBytes(candidate.file, file)) {
        held = candidate;
        break;
      }
    }
    if (compared) {
      // The paste has inserted its chip by now; the user may have removed it or the held file.
      if (!ownsAttachment()) return;
      if (held && !getComposerDraft(attachmentDraftTarget)?.files.some((f) => f.id === held?.id))
        held = undefined;
    }
    const heldDifferentBytes = candidates.length > 0 && !held;
    if (held) {
      const pasted = toKindScopedComposerContextId(record.kind, localId);
      const contextId = toKindScopedComposerContextId(record.kind, held.id);
      const prompt = getComposerDraft(composerDraftTarget)?.prompt ?? "";
      useComposerDraftStore.getState().setPrompt(
        composerDraftTarget,
        replaceComposerContextReferences(prompt, (occurrence) =>
          occurrence.contextId === pasted
            ? formatInlineContextReference({ ...occurrence, contextId })
            : occurrence.source,
        ),
      );
      // Undoing that rewrite must not bring back a chip without an image.
      if (stagedImage) getOrCreateEntry(attachmentTargetKey).undoableImages.set(pasted, contextId);
      return;
    }
    const replacesFileMarker =
      record.kind === "file" &&
      getComposerDraft(attachmentDraftTarget)?.files.some(
        (candidate) =>
          composerFileNeedsReattach(candidate) &&
          composerFileMatchesReattachMarker(candidate, metadata),
      );
    if (!replacesFileMarker && countReservedAttachments() >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      fail(m(msg("The attachment limit has been reached.")));
      return;
    }
    questionPreparation?.release();
    if (stagedImage) {
      const image = { ...stagedImage, previewUrl: URL.createObjectURL(file) };
      const accepted = addComposerDraftImages(attachmentDraftTarget, [image], { allowDuplicates });
      if (!accepted.includes(localId)) {
        fail(m(msg("The draft rejected this attachment (duplicate or attachment limit reached).")));
        return;
      }
      if (step) step.added = [...step.added, holdImageForUndo(attachmentDraftTarget, image)];
      await useComposerDraftStore
        .getState()
        .appendPersistedAttachments(attachmentDraftTarget, [image], serialized);
    } else {
      const { committedIds } = addComposerFilesToDraft(
        [{ type: "file", id: localId, ...metadata, file }],
        { allowDuplicates: heldDifferentBytes },
      );
      if (!committedIds.includes(localId))
        fail(m(msg("The draft rejected this attachment (duplicate or attachment limit reached).")));
    }
  };
  const importAttachmentRecord = async (
    record: Extract<ComposerContextRecord, { kind: "image" | "file" }>,
    localId: string,
    sourceEnvironmentId: EnvironmentId,
    step?: DraftImageChange,
  ) => {
    // The chip lands in the draft immediately while these bytes are still downloading. Count
    // the transfer against its own draft so a send cannot snapshot a message whose chip has no
    // attachment behind it, and so bytes for an abandoned draft never enter the next one.
    const importTargetKey = attachmentTargetKey;
    pendingDraftWork.begin(importTargetKey);
    const releaseRequests = questionRequests ? appAtomRegistry.mount(questionRequests) : undefined;
    const questionPreparation = questionAttachmentTarget
      ? holdQuestionAttachmentPreparation(questionAttachmentTarget)
      : null;
    const fail = (reason: string) => {
      invalidatePendingSubmit(attachmentTargetKey);
      toastManager.add({
        type: "error",
        title: m(msg`Couldn't bring ${{ name: record.name }} into this message`),
        description: m(msg`${{ reason }} Remove the chip or attach the file again.`),
      });
    };
    await runAttachmentImport(record, localId, sourceEnvironmentId, questionPreparation, fail, step)
      .catch(() => fail(m(msg("Downloading it from the source failed."))))
      .finally(() => {
        questionPreparation?.release();
        releaseRequests?.();
        pendingDraftWork.end(importTargetKey);
      });
  };
  const importContextRecords = (
    records: ReadonlyArray<ComposerContextRecord>,
    sourceEnvironmentId: EnvironmentId | null,
    threadDraftTarget = attachmentDraftTarget,
  ): ReadonlyMap<string, string> => {
    const rewritten = new Map<string, string>();
    const dependentAttachmentLocalIds = new Map<string, string>();
    const skippedDependentAttachmentIds = new Set<string>();
    let pasteStep: DraftImageChange | undefined;
    // Resolve annotations before their dependent screenshot records even if a foreign
    // clipboard producer emitted the records in a different order.
    const orderedRecords = records.toSorted((left, right) =>
      left.kind === "preview-annotation" && right.kind !== "preview-annotation"
        ? -1
        : right.kind === "preview-annotation" && left.kind !== "preview-annotation"
          ? 1
          : 0,
    );
    for (const candidate of orderedRecords) {
      // Producer ids fold into context ids, so two different excerpts can collide. Only skip
      // when the draft already holds the same payload; a colliding but different record is
      // re-minted under a fresh id so both survive the paste. Threads resolve below.
      const record = asKnownContextRecord(candidate);
      if (!record) continue;
      // A reminted annotation needs its screenshot under the new annotation id.
      const existing = dependentAttachmentLocalIds.has(record.contextId)
        ? undefined
        : composerContextImportLookupIds(record).flatMap((contextId) => {
            const found = composerContextRecords.get(contextId);
            return found ? [found] : [];
          })[0];
      // Upload completion can change the server id since copy; the local bytes still match.
      if (
        sourceEnvironmentId !== null &&
        (record.kind === "image" || record.kind === "file") &&
        (existing?.kind === "image" || existing?.kind === "file") &&
        existing.record.file !== null &&
        existing.record.file ===
          copiedComposerAttachmentFile(sourceEnvironmentId, record.attachmentId)
      )
        continue;
      const existingRecord =
        existing?.kind === "terminal"
          ? terminalContextRecord(existing.record)
          : existing?.kind === "review-comment"
            ? reviewCommentContextRecord(existing.record)
            : existing?.kind === "preview-annotation"
              ? previewAnnotationContextRecord(existing.record, {
                  screenshotContextId: composerImages.some(
                    (image) => image.id === existing.record.id,
                  )
                    ? existing.record.id
                    : undefined,
                })
              : existing?.kind === "thread" || existing?.kind === "environment"
                ? existing.record
                : existing
                  ? (uploadedContextRecordFromDraft(existing) ?? undefined)
                  : undefined;
      if (
        existingRecord &&
        isSameComposerContextPayload(existingRecord, record) &&
        record.kind !== "thread"
      ) {
        if (record.kind === "preview-annotation" && record.screenshotContextId) {
          skippedDependentAttachmentIds.add(record.screenshotContextId);
        }
        continue;
      }
      const conflicts = existing !== undefined;
      switch (record.kind) {
        case "terminal": {
          const threadId = activeThread?.id ?? activeThreadId;
          if (!threadId) break;
          const imported = terminalContextDraftFromRecord(record, threadId);
          const draft = conflicts ? { ...imported, id: randomUUID() } : imported;
          addComposerDraftTerminalContexts(composerDraftTarget, [draft], {
            appendReference: false,
          });
          // The store drops an excerpt the draft already holds; point the chip at the held one.
          const dedupKey = terminalContextDedupKey(draft);
          const kept = getComposerDraft(composerDraftTarget)?.terminalContexts.find(
            (entry) => terminalContextDedupKey(entry) === dedupKey,
          );
          rewritten.set(record.contextId, terminalContextReference(kept ?? draft).contextId);
          break;
        }
        case "review-comment": {
          const imported = reviewCommentFromRecord(record);
          const comment = conflicts ? { ...imported, id: randomUUID() } : imported;
          addComposerDraftReviewComment(composerDraftTarget, comment, {
            appendReference: false,
          });
          rewritten.set(record.contextId, reviewCommentContextId(comment.id));
          break;
        }
        case "element":
        case "preview-annotation": {
          const imported =
            record.kind === "element"
              ? elementContextToPreviewAnnotation(record, randomUUID(), new Date().toISOString())
              : previewAnnotationFromRecord(record);
          const annotation = conflicts ? { ...imported, id: randomUUID() } : imported;
          if (record.kind === "preview-annotation" && record.screenshotContextId) {
            dependentAttachmentLocalIds.set(record.screenshotContextId, annotation.id);
          }
          addComposerDraftPreviewAnnotation(composerDraftTarget, annotation, {
            appendReference: false,
          });
          rewritten.set(record.contextId, previewAnnotationContextId(annotation.id));
          break;
        }
        case "thread": {
          // The agent reads threads on its own server and the machines it links to; a pasted
          // thread from any other machine is dropped.
          if (
            record.environmentId !== environmentId &&
            !linkedEnvironments.has(record.environmentId)
          )
            break;
          // Threads reuse their destination record by identity, reminting only on an ID collision.
          const threads = getComposerDraft(threadDraftTarget)?.threadContexts ?? [];
          const attached = threads.find(
            (thread) =>
              thread.environmentId === record.environmentId && thread.threadId === record.threadId,
          );
          const imported =
            attached ??
            (threads.some((thread) => thread.contextId === record.contextId)
              ? { ...record, contextId: toKindScopedComposerContextId("thread", randomUUID()) }
              : record);
          addComposerDraftThreadContexts(threadDraftTarget, [imported], {
            appendReference: false,
          });
          rewritten.set(record.contextId, imported.contextId);
          break;
        }
        case "environment": {
          // A machine means the same machine from any thread, so a pasted one is kept,
          // but not in an answer to an agent's question, which carries no machines.
          if (questionAttachmentTarget !== null) break;
          addComposerDraftEnvironmentContexts(composerDraftTarget, [record], {
            appendReference: false,
          });
          rewritten.set(record.contextId, record.contextId);
          break;
        }
        case "image":
        case "file": {
          if (skippedDependentAttachmentIds.has(record.contextId)) break;
          if (questionAttachmentTarget === null && !conflicts) {
            const restored = matchRestorableQueuedAttachment({
              environmentId,
              sourceEnvironmentId,
              record,
              removedQueuedAttachments: removedQueuedAttachments ?? [],
            });
            if (restored) {
              onRestoreQueuedAttachment?.(restored.attachment);
              rewritten.set(record.contextId, restored.contextId);
              break;
            }
          }
          if (sourceEnvironmentId === null && !conflicts) {
            rewritten.set(record.contextId, record.contextId);
            break;
          }
          if (sourceEnvironmentId === null) break;
          // A cached file is added before its chip is inserted, too early to repoint the chip.
          // Only the very same file or upload is known to match here; the import compares bytes.
          const copied = copiedComposerAttachmentFile(sourceEnvironmentId, record.attachmentId);
          const held =
            record.kind === "file"
              ? heldFiles(
                  copied
                    ? { name: record.name, mimeType: copied.type, sizeBytes: copied.size }
                    : record,
                ).find((file) => isSameFile(file, copied, record.attachmentId, sourceEnvironmentId))
              : undefined;
          if (held) {
            rewritten.set(record.contextId, toKindScopedComposerContextId(record.kind, held.id));
            break;
          }
          const annotationId = dependentAttachmentLocalIds.get(record.contextId);
          const localId = annotationId ?? randomUUID();
          const contextId = toKindScopedComposerContextId(record.kind, localId);
          rewritten.set(record.contextId, contextId);
          // An annotation's screenshot comes and goes with the annotation.
          if (record.kind === "image" && annotationId === undefined) {
            pasteStep = pasteStep ?? { removed: [], added: [], index: Infinity };
            getOrCreateEntry(attachmentTargetKey).undoableImages.set(contextId, true);
            void importAttachmentRecord(record, localId, sourceEnvironmentId, pasteStep);
          } else void importAttachmentRecord(record, localId, sourceEnvironmentId);
          break;
        }
        default:
          break;
      }
    }
    // The paste inserts its chips after it asks for this import.
    if (pasteStep)
      queueMicrotask(() =>
        recordImageChangeStep(composerEditorRef, attachmentDraftTarget, pasteStep, true),
      );
    return rewritten;
  };
  const importContextFragment = (
    fragment: ComposerContextClipboardFragment,
  ): ReadonlyMap<string, string> =>
    importContextRecords(fragment.records, fragment.source.environmentId);
  const importContextFragmentStable = useStableCallback(importContextFragment);

  return {
    loadThreadTranscript,
    countReservedAttachments,
    countReservedAttachmentsStable,
    importContextRecords,
    importContextFragment,
    importContextFragmentStable,
  };
}
