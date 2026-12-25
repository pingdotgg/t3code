import { resolveQueuedEditExit } from "@t3tools/client-runtime/queued-run-edit";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
} from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextId,
  ComposerContextRecord,
  EnvironmentContextRecord,
  OrchestrationMessageContext,
  PreviewAnnotationContextRecord,
  ResponseContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { collectComposerPromptInlineTokens } from "@t3tools/client-runtime/composer-editor/mentions";
import {
  collectInlineContextIds,
  formatInlineContextReference,
  producerIdFromComposerContextId,
  removeInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  replaceComposerContextReferences,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import * as Equal from "effect/Equal";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  terminalContextDedupKey,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { getMessages, msg } from "gt-react";

import { movePendingKeys } from "./pendingKeys";
import {
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "./preparingComposerImages";
import { discardComposerDraftContent } from "../../lib/discardComposerDraft";
import {
  asKnownContextRecord,
  attachmentContextRecord,
  buildMessageContext,
  isResponseContextRecord,
  isSameComposerContextPayload,
  previewAnnotationContextId,
  previewAnnotationContextRecord,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentContextReference,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
} from "../../lib/composerContextRecords";
import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";

export function isQueuedImageAttachment(
  attachment: ChatAttachment,
): attachment is ChatImageAttachment {
  return attachment.type === "image";
}

export function isQueuedFileAttachment(
  attachment: ChatAttachment,
): attachment is ChatFileAttachment {
  return attachment.type === "file";
}

export function attachmentContextIdsForRecord(
  context: OrchestrationMessageContext | undefined,
  attachment: Pick<ChatAttachment, "id" | "type">,
): ComposerContextId[] {
  return (context?.records ?? []).flatMap((record) =>
    record.kind === attachment.type &&
    "attachmentId" in record &&
    record.attachmentId === attachment.id
      ? [record.contextId]
      : [],
  );
}

export function matchRestorableQueuedAttachment(input: {
  readonly environmentId: EnvironmentId;
  readonly sourceEnvironmentId: EnvironmentId | null;
  readonly record: Extract<ComposerContextRecord, { kind: "image" | "file" }>;
  readonly removedQueuedAttachments: ReadonlyArray<{
    readonly attachment: ChatAttachment;
    readonly contextIds: ReadonlyArray<ComposerContextId>;
  }>;
}): { readonly attachment: ChatAttachment; readonly contextId: ComposerContextId } | null {
  if (input.sourceEnvironmentId !== input.environmentId) return null;
  const match = input.removedQueuedAttachments.find(
    ({ attachment, contextIds }) =>
      (isQueuedImageAttachment(attachment) || isQueuedFileAttachment(attachment)) &&
      attachment.type === input.record.kind &&
      contextIds.some((contextId) =>
        isSameComposerContextPayload(
          attachmentContextRecord({
            attachment,
            attachmentId: attachment.id,
            contextId,
          }),
          input.record,
        ),
      ),
  );
  if (!match || match.contextIds.length === 0) return null;
  const contextId =
    match.contextIds.find((candidate) => candidate === input.record.contextId) ??
    match.contextIds[0]!;
  return { attachment: match.attachment, contextId };
}

export interface HydratedQueuedEditContext {
  readonly text: string;
  readonly reply: ResponseContextRecord | null;
  readonly threadContexts: ThreadContextRecord[];
  readonly environmentContexts: EnvironmentContextRecord[];
  readonly terminalContexts: TerminalContextDraft[];
  readonly reviewComments: ReviewCommentContext[];
  readonly previewAnnotations: PreviewAnnotationPayload[];
  readonly originalPreviewAnnotations: ReadonlyMap<
    ComposerContextId,
    PreviewAnnotationContextRecord
  >;
  readonly rewrittenChips: ReadonlyMap<string, string>;
}

export function draftContextRecords(draft: {
  readonly terminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly environmentContexts: ReadonlyArray<EnvironmentContextRecord>;
}): ReadonlyArray<ComposerContextRecord> {
  return (
    buildMessageContext({
      terminalContexts: draft.terminalContexts,
      reviewComments: draft.reviewComments,
      previewAnnotations: draft.previewAnnotations,
      threadContexts: draft.threadContexts,
      environmentContexts: draft.environmentContexts,
    })?.records ?? []
  );
}

const SELECTED_ELEMENTS_SUMMARY_PREFIX = /^(\d+ selected elements?)\b/;

/** Preserves unrepresented element counts from older records while keeping region/drawing edits. */
export function reconcilePreviewAnnotationTargetSummary(
  rebuilt: PreviewAnnotationContextRecord,
  original: PreviewAnnotationContextRecord,
): string {
  if ((rebuilt.elements?.length ?? 0) > 0 || original.targetSummary.length === 0) {
    return rebuilt.targetSummary;
  }
  if (rebuilt.targetSummary.length === 0) {
    return original.targetSummary;
  }
  const leadingElements = SELECTED_ELEMENTS_SUMMARY_PREFIX.exec(original.targetSummary)?.[1];
  if (
    leadingElements === undefined ||
    SELECTED_ELEMENTS_SUMMARY_PREFIX.test(rebuilt.targetSummary)
  ) {
    return rebuilt.targetSummary;
  }
  return `${leadingElements}, ${rebuilt.targetSummary}`;
}

export function previewAnnotationRoundTripsLosslessly(
  record: PreviewAnnotationContextRecord,
): boolean {
  return (
    previewAnnotationContextRecord(previewAnnotationFromRecord(record)).targetSummary ===
    record.targetSummary
  );
}

export function hydrateQueuedEditContext(input: {
  readonly threadId: ThreadId;
  readonly sentText: string;
  readonly context: OrchestrationMessageContext | undefined;
}): HydratedQueuedEditContext {
  const referenced = new Set(collectInlineContextIds(input.sentText));
  const records = (input.context?.records ?? []).filter((record) =>
    referenced.has(record.contextId),
  );
  // A reply shows above the composer while its message is edited, not as a chip in the text.
  // Only the reply the text still points at: a removed or replaced one stays behind as a record.
  const reply = records.find(isResponseContextRecord) ?? null;
  const threadContexts: ThreadContextRecord[] = [];
  const environmentContexts: EnvironmentContextRecord[] = [];
  const terminalContexts: TerminalContextDraft[] = [];
  const reviewComments: ReviewCommentContext[] = [];
  const previewAnnotations: PreviewAnnotationPayload[] = [];
  const originalPreviewAnnotations = new Map<ComposerContextId, PreviewAnnotationContextRecord>();
  const rewrittenChips = new Map<string, string>();
  const nowIso = new Date().toISOString();

  for (const [index, candidate] of records.entries()) {
    const record = asKnownContextRecord(candidate);
    if (!record) continue;
    switch (record.kind) {
      case "thread":
        threadContexts.push(record);
        break;
      case "environment":
        environmentContexts.push(record);
        break;
      case "terminal": {
        if (record.terminalId.trim().length === 0 || record.terminalLabel.trim().length === 0) {
          break;
        }
        const imported = terminalContextDraftFromRecord(record, input.threadId);
        const normalizedId = toComposerContextId(imported.id);
        const baseDraft: TerminalContextDraft = { ...imported, id: normalizedId };
        const duplicate = terminalContexts.find(
          (entry) => terminalContextDedupKey(entry) === terminalContextDedupKey(baseDraft),
        );
        const draft =
          duplicate ??
          (terminalContexts.some((entry) => entry.id === baseDraft.id)
            ? { ...baseDraft, id: toComposerContextId(`${baseDraft.id}-${index}`) }
            : baseDraft);
        if (!duplicate) terminalContexts.push(draft);
        const reference = terminalContextReference(draft);
        if (reference.contextId !== record.contextId) {
          rewrittenChips.set(record.contextId, formatInlineContextReference(reference));
        }
        break;
      }
      case "review-comment": {
        const imported = reviewCommentFromRecord(record);
        const comment = reviewComments.some((entry) => entry.id === imported.id)
          ? { ...imported, id: `${imported.id}-${index}` }
          : imported;
        reviewComments.push(comment);
        const reference = reviewCommentContextReference(comment);
        if (reference.contextId !== record.contextId) {
          rewrittenChips.set(record.contextId, formatInlineContextReference(reference));
        }
        break;
      }
      case "preview-annotation": {
        const imported = previewAnnotationFromRecord(record);
        const annotation = previewAnnotations.some((entry) => entry.id === imported.id)
          ? { ...imported, id: `${imported.id}-${index}` }
          : imported;
        previewAnnotations.push(annotation);
        const reference = previewAnnotationContextReference(annotation);
        if (reference.contextId !== record.contextId) {
          rewrittenChips.set(record.contextId, formatInlineContextReference(reference));
        }
        originalPreviewAnnotations.set(previewAnnotationContextId(annotation.id), record);
        break;
      }
      case "element": {
        const baseId = producerIdFromComposerContextId("element", record.contextId);
        const id = previewAnnotations.some((entry) => entry.id === baseId)
          ? `${baseId}-element-${index}`
          : baseId;
        const annotation = elementContextToPreviewAnnotation(record, id, nowIso);
        previewAnnotations.push(annotation);
        rewrittenChips.set(
          record.contextId,
          formatInlineContextReference(previewAnnotationContextReference(annotation)),
        );
        break;
      }
      default:
        break;
    }
  }

  const withoutReply = reply
    ? removeInlineContextReference(input.sentText, reply.contextId).prompt
    : input.sentText;
  const rewrittenText =
    rewrittenChips.size > 0
      ? replaceComposerContextReferences(
          withoutReply,
          (occurrence) => rewrittenChips.get(occurrence.contextId) ?? occurrence.source,
        )
      : withoutReply;
  const text = restoreTrailingTokenSpace(rewrittenText, collectComposerPromptInlineTokens);

  return {
    text,
    reply,
    threadContexts,
    environmentContexts,
    terminalContexts,
    reviewComments,
    previewAnnotations,
    originalPreviewAnnotations,
    rewrittenChips,
  };
}

export function backfillResumedQueuedEditDraft(
  target: ComposerThreadTarget,
  hydrated: HydratedQueuedEditContext,
): void {
  const store = useComposerDraftStore.getState();
  const savedDraft = store.getComposerDraft(target);
  if (!savedDraft) return;
  let prompt = savedDraft.prompt;
  if (hydrated.rewrittenChips.size > 0) {
    const rewritten = replaceComposerContextReferences(
      prompt,
      (occurrence) => hydrated.rewrittenChips.get(occurrence.contextId) ?? occurrence.source,
    );
    if (rewritten !== prompt) {
      store.setPrompt(target, rewritten);
      prompt = rewritten;
    }
  }
  const savedChipIds = new Set(collectInlineContextIds(prompt));

  const missingThreads = hydrated.threadContexts.filter(
    (record) =>
      savedChipIds.has(record.contextId) &&
      !savedDraft.threadContexts.some((existing) => existing.contextId === record.contextId),
  );
  if (missingThreads.length > 0) {
    store.setThreadContexts(target, [...savedDraft.threadContexts, ...missingThreads]);
  }

  const missingEnvironments = hydrated.environmentContexts.filter(
    (record) =>
      savedChipIds.has(record.contextId) &&
      !savedDraft.environmentContexts.some((existing) => existing.contextId === record.contextId),
  );
  if (missingEnvironments.length > 0) {
    store.setEnvironmentContexts(target, [
      ...savedDraft.environmentContexts,
      ...missingEnvironments,
    ]);
  }

  let terminalChanged = false;
  const hydratedTerminalsById = new Map(
    hydrated.terminalContexts.map((context) => [context.id, context] as const),
  );
  const nextTerminals = savedDraft.terminalContexts.map((existing) => {
    if (existing.text.trim().length > 0) return existing;
    const restored = hydratedTerminalsById.get(existing.id);
    if (!restored || restored.text.trim().length === 0) return existing;
    terminalChanged = true;
    return { ...existing, text: restored.text };
  });
  for (const context of hydrated.terminalContexts) {
    if (
      savedChipIds.has(terminalContextReference(context).contextId) &&
      !nextTerminals.some((existing) => existing.id === context.id)
    ) {
      nextTerminals.push(context);
      terminalChanged = true;
    }
  }
  if (terminalChanged) store.setTerminalContexts(target, nextTerminals);

  const missingReviewComments = hydrated.reviewComments.filter(
    (comment) =>
      savedChipIds.has(reviewCommentContextId(comment.id)) &&
      !savedDraft.reviewComments.some((existing) => existing.id === comment.id),
  );
  if (missingReviewComments.length > 0) {
    store.setReviewComments(target, [...savedDraft.reviewComments, ...missingReviewComments]);
  }

  const missingAnnotations = hydrated.previewAnnotations.filter(
    (annotation) =>
      savedChipIds.has(previewAnnotationContextId(annotation.id)) &&
      !savedDraft.previewAnnotations.some((existing) => existing.id === annotation.id),
  );
  if (missingAnnotations.length > 0) {
    store.setPreviewAnnotations(target, [...savedDraft.previewAnnotations, ...missingAnnotations]);
  }
}

export function discardQueuedEditDraft(target: ComposerThreadTarget): void {
  discardComposerDraftContent(target);
  useComposerDraftStore.getState().clearDraftThread(target);
}

export function recoverQueuedMessageEdit(input: {
  readonly editTarget: ComposerThreadTarget;
  readonly threadTarget: ComposerThreadTarget;
  readonly originalText: string;
  readonly originalModelSelection?: ModelSelection;
  readonly originalReplyTo: ResponseContextRecord | null;
  readonly originalContextRecords?: ReadonlyArray<ComposerContextRecord> | undefined;
  readonly removedExistingAttachment?: boolean;
  readonly existingAttachmentContextIds?: ReadonlyArray<string>;
}): "kept" | "discarded" | "clean" {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(input.editTarget);
  const strippedPrompt =
    draft && (input.existingAttachmentContextIds?.length ?? 0) > 0
      ? input.existingAttachmentContextIds!.reduce(
          (prompt, contextId) => removeInlineContextReference(prompt, contextId).prompt,
          draft.prompt,
        )
      : draft?.prompt;
  const recoveredDraft =
    draft && strippedPrompt !== undefined && strippedPrompt !== draft.prompt
      ? { ...draft, prompt: strippedPrompt }
      : draft;
  const modelSelection = draft?.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
  const modelChanged =
    modelSelection !== undefined && !Equal.equals(modelSelection, input.originalModelSelection);
  const editPreparingImages = countPreparingComposerImages(composerTargetKey(input.editTarget));
  const contextChanged =
    input.originalContextRecords !== undefined &&
    !Equal.equals(draft ? draftContextRecords(draft) : [], input.originalContextRecords);
  const recovery = resolveQueuedEditExit({
    editChanged:
      modelChanged ||
      contextChanged ||
      input.removedExistingAttachment === true ||
      !Equal.equals(draft?.replyTo ?? null, input.originalReplyTo) ||
      editPreparingImages > 0 ||
      (draft !== null &&
        (draft.prompt !== input.originalText || draft.images.length > 0 || draft.files.length > 0)),
    // A cleared edit has nothing to put back, so it can only be discarded.
    threadDraftEmpty:
      (composerDraftHasUserContent(recoveredDraft) || editPreparingImages > 0) &&
      !composerDraftHasUserContent(store.getComposerDraft(input.threadTarget)) &&
      countPreparingComposerImages(composerTargetKey(input.threadTarget)) === 0,
  });
  // Keys can join an occupied draft without copying the original queued message back into it.
  const movedKeys = movePendingKeys(
    composerTargetKey(input.editTarget),
    composerTargetKey(input.threadTarget),
  );
  if (recovery === "kept") {
    if (draft && strippedPrompt !== undefined && strippedPrompt !== draft.prompt) {
      store.setPrompt(input.editTarget, strippedPrompt);
    }
    store.moveComposerContent(input.editTarget, input.threadTarget);
    movePreparingComposerImagesToThread(composerTargetKey(input.editTarget), input.threadTarget);
    if (modelChanged)
      store.setModelSelection(input.threadTarget, modelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    store.clearComposerContent(input.editTarget);
    store.clearDraftThread(input.editTarget);
  } else {
    discardQueuedEditDraft(input.editTarget);
  }
  return movedKeys && recovery === "clean" ? "kept" : recovery;
}

export async function prepareQueuedEditAttachments(input: {
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly uploadFiles: (
    files: ReadonlyArray<ComposerFileAttachment>,
  ) => Promise<ReadonlyArray<ChatAttachment>>;
  readonly readImage: (file: File) => Promise<string>;
}) {
  const files = input.files.length === 0 ? [] : await input.uploadFiles(input.files);
  if (files.length !== input.files.length)
    throw new Error((await getMessages())(msg("Retry or remove failed uploads before saving.")));
  const images = await Promise.all(
    input.images.map(async (image) => ({
      type: "image" as const,
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: await input.readImage(image.file),
      ...(image.source ? { source: image.source } : {}),
    })),
  );
  return [...input.existingAttachments, ...images, ...files];
}
