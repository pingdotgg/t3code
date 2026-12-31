import {
  pickComposerFiles,
  pickComposerMedia,
  type ComposerMediaSource,
  type DraftComposerAttachment,
} from "../lib/composerImages";
import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { startComposerDraftOperation } from "./composerDraftOperations";
import { changeQuestionAttachmentPreparation } from "./question-attachments";
import {
  appendComposerDraftAttachments,
  clearComposerDraft,
  getComposerDraftSnapshot,
  hasUnreadLookalikeFiles,
  readLookalikeFiles,
  releaseUnusedComposerAttachmentFiles,
} from "./use-composer-drafts";

const imagePreparations = new Map<string, Set<(threadKey: string | null) => void>>();

/** A paste or accepted picker selection can finish in the thread draft. */
export function startQuestionImagePreparation(key: string, waitingForSelection = false) {
  const addition = beginAttachmentAddition();
  let destination: string | null = key;
  let threadOperation: ReturnType<typeof startComposerDraftOperation> | undefined;
  const resolve = (threadKey: string | null) => {
    destination = waitingForSelection ? null : threadKey;
    if (destination !== null) threadOperation = startComposerDraftOperation(destination);
  };
  const pending = imagePreparations.get(key) ?? new Set();
  pending.add(resolve);
  imagePreparations.set(key, pending);
  changeQuestionAttachmentPreparation(key, 1);
  const currentDestination = () => (threadOperation?.signal.aborted ? null : destination);
  return {
    acceptSelection: () => {
      if (destination !== key) return false;
      waitingForSelection = false;
      return true;
    },
    destination: currentDestination,
    complete: async (
      result: { attachments: ReadonlyArray<DraftComposerAttachment>; error: string | null },
      scope: QuestionAttachmentScope,
    ) => {
      const attachments = await readLookalikeFiles(currentDestination, result.attachments);
      const target = currentDestination();
      if (attachments === null || target === null || (target === key && !scope.isActive())) {
        await releaseUnusedComposerAttachmentFiles(result.attachments);
        return { error: null, rejected: 0 };
      }
      const rejected =
        target === key
          ? scope.append(attachments, addition)
          : appendUnsentQuestionAttachments(target, attachments, { addition });
      return { error: result.error, rejected };
    },
    finish: () => {
      endAttachmentAddition(addition);
      threadOperation?.finish();
      if (imagePreparations.get(key) !== pending || !pending.delete(resolve)) return;
      if (pending.size === 0) imagePreparations.delete(key);
      changeQuestionAttachmentPreparation(key, -1);
    },
  };
}

export function resolveQuestionImagePreparations(key: string, threadKey: string | null): void {
  const pending = imagePreparations.get(key);
  imagePreparations.delete(key);
  for (const resolve of pending ?? []) resolve(threadKey);
}

export function appendUnsentQuestionAttachments(
  threadKey: string,
  attachments: Parameters<typeof appendComposerDraftAttachments>[1],
  options?: Pick<
    NonNullable<Parameters<typeof appendComposerDraftAttachments>[2]>,
    "addition" | "allOrNothing" | "uncapped"
  >,
): number {
  const { text } = getComposerDraftSnapshot(threadKey);
  // Chips go after the draft's text, never over a selection the user left in it.
  return appendComposerDraftAttachments(threadKey, attachments, {
    appendReference: true,
    insertion: { text, start: text.length, end: text.length },
    ...options,
  });
}

/**
 * Moves a question draft's attachments to the thread draft. When the thread draft has no room
 * for all of them it moves none and returns false: what it rejects would be deleted.
 */
export function moveQuestionAttachmentsToThread(
  key: string,
  threadKey: string,
): "moved" | "full" | "reading" {
  const { attachments } = getComposerDraftSnapshot(key);
  if (attachments.length === 0) return "moved";
  // A file that looks like one in the thread draft is read first, as a preparation of the question.
  if (hasUnreadLookalikeFiles(threadKey, attachments)) {
    changeQuestionAttachmentPreparation(key, 1);
    void readLookalikeFiles(() => threadKey, attachments).finally(() =>
      changeQuestionAttachmentPreparation(key, -1),
    );
    return "reading";
  }
  if (appendUnsentQuestionAttachments(threadKey, attachments, { allOrNothing: true }) > 0)
    return "full";
  clearComposerDraft(key);
  return "moved";
}

interface QuestionAttachmentScope {
  readonly isActive: () => boolean;
  readonly append: (
    attachments: ReadonlyArray<DraftComposerAttachment>,
    addition: AttachmentAddition,
  ) => number;
}

export async function pickQuestionAttachments(
  input: QuestionAttachmentScope & {
    readonly key: string;
    readonly kind: ComposerMediaSource | "files";
    readonly maxUploadBytes?: number | undefined;
    readonly resizeImages?: boolean;
  },
): Promise<{ error: string | null; rejected: number }> {
  const preparation = startQuestionImagePreparation(input.key, true);
  try {
    const existingCount = getComposerDraftSnapshot(input.key).attachments.length;
    const acceptSelection = () => input.isActive() && preparation.acceptSelection();
    const result =
      input.kind === "files"
        ? await pickComposerFiles({
            existingCount,
            maxBytes: input.maxUploadBytes,
            acceptSelection,
            resizeImages: input.resizeImages,
          })
        : await pickComposerMedia({
            existingCount,
            source: input.kind,
            maxVideoBytes: input.maxUploadBytes,
            acceptSelection,
            resizeImages: input.resizeImages,
          });
    const attachments = "files" in result ? result.files : result.attachments;
    return await preparation.complete({ attachments, error: result.error }, input);
  } finally {
    preparation.finish();
  }
}
