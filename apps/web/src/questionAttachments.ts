import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  resolvedQuestionDraftKeys,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadContextRecord,
  type ThreadId,
} from "@t3tools/contracts";
import { create } from "zustand";
import {
  type ComposerThreadTarget,
  composerTargetKey,
  DraftId,
  useComposerDraftStore,
} from "./composerDraftStore";
import {
  cancelPreparingComposerImages,
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "./components/chat/preparingComposerImages";
import { releaseDraftAttachments } from "./lib/attachmentUploadQueue";
import {
  carryDisplacedCustomAnswerIntoPrompt,
  threadContextsReferencedByAnswer,
} from "./pendingUserInput";

/** Edited question answers, keyed by `userInputDraftKey`; suggested answers are not stored. */
export const usePendingUserInputAnswers = create<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>(() => ({}));
export const usePendingUserInputQuestionIndex = create<Record<string, number>>(() => ({}));

function questionAttachmentDraftPrefix(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${encodeURIComponent(JSON.stringify(environmentId))}:question-${encodeURIComponent(JSON.stringify(threadId))}-`;
}

export function questionAttachmentDraftId(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: string,
  questionId: string,
): DraftId {
  return DraftId.make(
    `${questionAttachmentDraftPrefix(environmentId, threadId)}${encodeURIComponent(JSON.stringify([requestId, questionId]))}`,
  );
}

type OpenQuestionAttachmentDraft = {
  readonly draftId: DraftId;
  readonly requestKeys: ReadonlyArray<DraftId>;
};

const openQuestionDrafts = new Map<string, OpenQuestionAttachmentDraft>();

export function openQuestionAttachmentDraft(
  threadRef: ScopedThreadRef,
): OpenQuestionAttachmentDraft | null {
  return openQuestionDrafts.get(scopedThreadKey(threadRef)) ?? null;
}

export function countQuestionRequestAttachments(draftId: DraftId): number | null {
  for (const draft of openQuestionDrafts.values()) {
    if (draft.draftId === draftId) return countQuestionAttachments(draft.requestKeys);
  }
  return null;
}

export function trackOpenQuestionAttachmentDraft(
  threadRef: ScopedThreadRef,
  draft: OpenQuestionAttachmentDraft,
): () => void {
  const key = scopedThreadKey(threadRef);
  openQuestionDrafts.set(key, draft);
  return () => {
    if (openQuestionDrafts.get(key) === draft) openQuestionDrafts.delete(key);
  };
}

export const useQuestionAttachmentPreparation = create<{ counts: Record<string, number> }>(() => ({
  counts: {},
}));

export function countQuestionAttachments(keys: ReadonlyArray<DraftId>): number {
  const store = useComposerDraftStore.getState();
  const { counts } = useQuestionAttachmentPreparation.getState();
  return keys.reduce((total, key) => {
    const draft = store.getComposerDraft(key);
    return total + (draft?.images.length ?? 0) + (draft?.files.length ?? 0) + (counts[key] ?? 0);
  }, 0);
}

export function changeQuestionAttachmentPreparation(key: DraftId, delta: number): void {
  useQuestionAttachmentPreparation.setState((state) =>
    delta < 0 && !(key in state.counts)
      ? state
      : {
          counts: { ...state.counts, [key]: Math.max(0, (state.counts[key] ?? 0) + delta) },
        },
  );
}

/** Releases the draft's attachments except `keepIds`, which have moved to another draft. */
export function clearQuestionAttachmentDraft(
  key: DraftId,
  keepIds: ReadonlySet<string> = new Set(),
): void {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(key);
  if (draft) {
    releaseDraftAttachments([...draft.images, ...draft.files].filter(({ id }) => !keepIds.has(id)));
    for (const image of draft.images) {
      if (!keepIds.has(image.id) && image.previewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(image.previewUrl);
      }
    }
  }
  store.clearComposerContent(key);
  if (countPreparingComposerImages(key) > 0) cancelPreparingComposerImages(key);
  useQuestionAttachmentPreparation.setState(({ counts }) => {
    const next = { ...counts };
    delete next[key];
    return { counts: next };
  });
}

/**
 * Moves a draft's files and images (only `ids`, when given) to another draft and returns the
 * ids that arrived. One the destination has no room for, or already holds a copy of, is
 * released. Thread chips stay behind: an answer restored with undo still references them.
 */
export function moveDraftAttachments(
  from: ComposerThreadTarget,
  to: ComposerThreadTarget,
  ids?: ReadonlySet<string>,
): string[] {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(from);
  const wanted = ({ id }: { readonly id: string }) => ids === undefined || ids.has(id);
  const images = draft?.images.filter(wanted) ?? [];
  const files = draft?.files.filter(wanted) ?? [];
  const attachments = [...images, ...files];
  if (!draft || attachments.length === 0) return [];
  store.addImages(to, images);
  store.addFiles(to, files);
  const destination = useComposerDraftStore.getState().getComposerDraft(to);
  const arrived = new Set(
    [...(destination?.images ?? []), ...(destination?.files ?? [])].map(({ id }) => id),
  );
  // Only a mounted composer re-serializes images, so carry their saved copies for a reload.
  void store.appendPersistedAttachments(to, images, draft.persistedAttachments);
  releaseDraftAttachments(attachments.filter(({ id }) => !arrived.has(id)));
  store.removeMovedAttachments(from, new Set(attachments.map(({ id }) => id)));
  return attachments.filter(({ id }) => arrived.has(id)).map(({ id }) => id);
}

/**
 * Whether every file and image on the question draft `key` has room where it would go: settled
 * ones to `target`, ones still compressing to `thread`. Images compressing hold slots too.
 */
export function questionAttachmentsFit(
  key: DraftId,
  target: ComposerThreadTarget,
  thread: ScopedThreadRef,
): boolean {
  const store = useComposerDraftStore.getState();
  const settled = (draft: ComposerThreadTarget) => {
    const current = store.getComposerDraft(draft);
    return (current?.images.length ?? 0) + (current?.files.length ?? 0);
  };
  const reserved = (draft: ComposerThreadTarget) =>
    settled(draft) + countPreparingComposerImages(composerTargetKey(draft));
  const preparing = countPreparingComposerImages(key);
  const targetKey = composerTargetKey(target);
  const threadKey = scopedThreadKey(thread);
  if (targetKey === threadKey) {
    return reserved(target) + settled(key) + preparing <= PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
  }
  return (
    reserved(target) + settled(key) <= PROVIDER_SEND_TURN_MAX_ATTACHMENTS &&
    reserved(thread) + preparing <= PROVIDER_SEND_TURN_MAX_ATTACHMENTS
  );
}

/**
 * An option replaced the question's custom answer, so what was attached to that answer leaves
 * the question for `target` with its text; left behind, it would be sent with the option.
 * Images still compressing land in the thread's own draft. Check `questionAttachmentsFit` first:
 * what `target` has no room for is released.
 */
export function setQuestionAttachmentsAside(
  key: DraftId,
  target: ComposerThreadTarget,
  thread: ScopedThreadRef,
): string[] {
  if (countPreparingComposerImages(key) > 0) {
    movePreparingComposerImagesToThread(key, thread);
    useQuestionAttachmentPreparation.setState(({ counts }) => {
      const next = { ...counts };
      delete next[key];
      return { counts: next };
    });
  }
  return moveDraftAttachments(key, target);
}

/** Clears the thread's question attachment drafts for every request outside `pendingRequestIds`. */
function pruneResolvedQuestionAttachmentDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  pendingRequestIds: ReadonlyArray<string>,
): void {
  const keys = new Set([
    ...Object.keys(useComposerDraftStore.getState().draftsByThreadKey),
    ...Object.keys(useQuestionAttachmentPreparation.getState().counts),
  ]);
  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  for (const key of resolvedQuestionDraftKeys(keys, prefix, pendingRequestIds)) {
    clearQuestionAttachmentDraft(DraftId.make(key));
  }
}

/**
 * Stop cancels an open question and a provider timeout expires it; neither sent
 * the typed answers, so they move to the thread's own draft (not a queued-message
 * edit the composer may be showing) with the thread chips they reference and
 * every file or image attached to them.
 */
function returnUnsentAnswersToThreadDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId>,
): void {
  const answers = usePendingUserInputAnswers.getState();
  const store = useComposerDraftStore.getState();
  const target = scopeThreadRef(environmentId, threadId);
  const currentPrompt = store.getComposerDraft(target)?.prompt ?? "";
  let prompt = currentPrompt;
  const threadContexts: ThreadContextRecord[] = [];
  for (const requestId of unansweredRequestIds) {
    const drafts = answers[userInputDraftKey(environmentId, threadId, requestId)] ?? {};
    for (const [questionId, { customAnswer }] of Object.entries(drafts)) {
      const nextPrompt = carryDisplacedCustomAnswerIntoPrompt(prompt, customAnswer);
      if (nextPrompt === prompt) continue;
      prompt = nextPrompt;
      const questionDraft = store.getComposerDraft(
        questionAttachmentDraftId(environmentId, threadId, requestId, questionId),
      );
      threadContexts.push(
        ...threadContextsReferencedByAnswer(
          customAnswer ?? "",
          questionDraft?.threadContexts ?? [],
        ),
      );
    }
  }
  if (prompt !== currentPrompt) {
    store.setPrompt(target, prompt);
    store.addThreadContexts(target, threadContexts, { appendReference: false });
  }

  const threadPrefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const preparingKeys = Object.keys(useQuestionAttachmentPreparation.getState().counts);
  const otherRequestKeys = new Set(
    resolvedQuestionDraftKeys(
      [...preparingKeys, ...Object.keys(store.draftsByThreadKey)],
      threadPrefix,
      unansweredRequestIds,
    ),
  );
  const wasUnanswered = (key: string) => key.startsWith(threadPrefix) && !otherRequestKeys.has(key);
  for (const key of preparingKeys.filter(wasUnanswered)) {
    movePreparingComposerImagesToThread(key, target);
  }
  const questionDrafts = Object.entries(store.draftsByThreadKey).filter(([key]) =>
    wasUnanswered(key),
  );
  const images = questionDrafts.flatMap(([, draft]) => draft.images);
  const files = questionDrafts.flatMap(([, draft]) => draft.files);
  if (images.length === 0 && files.length === 0) return;
  store.addImages(target, images);
  store.addFiles(target, files);
  const moved = useComposerDraftStore.getState().getComposerDraft(target);
  const movedIds = new Set([...(moved?.images ?? []), ...(moved?.files ?? [])].map(({ id }) => id));
  // Only a mounted composer re-serializes images, so carry their saved copies for a reload.
  void store.appendPersistedAttachments(
    target,
    images,
    questionDrafts.flatMap(([, draft]) => draft.persistedAttachments),
  );
  for (const [key] of questionDrafts) clearQuestionAttachmentDraft(DraftId.make(key), movedIds);
}

// Resolution can come from anywhere: another device, an interrupt, the turn
// ending, or a reload over drafts for requests resolved meanwhile. One listener,
// so unsent answers and their chips are read before their drafts are pruned.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
  returnUnsentAnswersToThreadDraft(environmentId, threadId, unansweredRequestIds);
  usePendingUserInputAnswers.setState(
    (existing) =>
      pruneResolvedUserInputDrafts(existing, environmentId, threadId, pendingRequestIds),
    true,
  );
  usePendingUserInputQuestionIndex.setState(
    (existing) =>
      pruneResolvedUserInputDrafts(existing, environmentId, threadId, pendingRequestIds),
    true,
  );
  pruneResolvedQuestionAttachmentDrafts(environmentId, threadId, pendingRequestIds);
});
