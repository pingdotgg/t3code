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
import { appAtomRegistry } from "./atom-registry";
import {
  changeQuestionAttachmentPreparation,
  questionAttachmentPreparationAtom,
} from "./question-attachments";
import {
  appendComposerDraftAttachments,
  clearComposerDraft,
  digestLookalikeFiles,
  getComposerDraftSnapshot,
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
      const compared = currentDestination();
      if (compared !== null) await digestLookalikeFiles(compared, result.attachments);
      const target = currentDestination();
      if (target === null || (target === key && !scope.isActive())) {
        await releaseUnusedComposerAttachmentFiles(result.attachments);
        return { error: null, rejected: 0 };
      }
      const rejected =
        target === key
          ? scope.append(result.attachments, addition)
          : appendUnsentQuestionAttachments(target, result.attachments, { addition });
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
 * Await before moving a question's attachments, so a file the thread already holds takes no slot.
 * Undefined when none look alike; resolves to false when the question closed meanwhile.
 */
export function compareQuestionFilesWithThread(
  key: string,
  threadKey: string,
): Promise<boolean> | undefined {
  const comparing = digestLookalikeFiles(threadKey, getComposerDraftSnapshot(key).attachments);
  if (!comparing) return undefined;
  // Counted as preparing, so the answer cannot be sent or changed to another option meanwhile.
  changeQuestionAttachmentPreparation(key, 1);
  return comparing.then(() => {
    const open = key in appAtomRegistry.get(questionAttachmentPreparationAtom);
    changeQuestionAttachmentPreparation(key, -1);
    return open;
  });
}

/**
 * Moves a question draft's attachments to the thread draft. When the thread draft has no room
 * for all of them it moves none and returns false: what it rejects would be deleted.
 */
export function moveQuestionAttachmentsToThread(key: string, threadKey: string): boolean {
  const { attachments } = getComposerDraftSnapshot(key);
  if (attachments.length === 0) return true;
  if (appendUnsentQuestionAttachments(threadKey, attachments, { allOrNothing: true }) > 0)
    return false;
  clearComposerDraft(key);
  return true;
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
