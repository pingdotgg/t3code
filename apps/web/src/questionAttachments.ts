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
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  composerTargetKey,
  countComposerAttachmentsIncludingStored,
  DraftId,
  questionAttachmentDraftPrefix,
  useComposerDraftStore,
} from "./composerDraftStore";
import {
  cancelPreparingComposerImages,
  countPreparingComposerImages,
  getPreparingComposerImages,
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

export function openQuestionRequestKeys(draftId: DraftId): ReadonlyArray<DraftId> | null {
  for (const draft of openQuestionDrafts.values()) {
    if (draft.draftId === draftId) return draft.requestKeys;
  }
  return null;
}

export function countQuestionRequestAttachments(draftId: DraftId): number | null {
  const requestKeys = openQuestionRequestKeys(draftId);
  return requestKeys ? countQuestionAttachments(requestKeys) : null;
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
    return (
      total +
      (draft?.images.length ?? 0) +
      (draft?.files.length ?? 0) +
      Math.max(counts[key] ?? 0, countPreparingComposerImages(key))
    );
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
 * Moves files and images (only `ids`, when given) between drafts; returns arrived ids or a failure
 * reason (`"limit"`, `"conflict"`, or `"storage"`), leaving sources and preview URLs untouched on
 * failure. Releases duplicates on commit and keeps thread chips behind for undo.
 */
export function moveDraftAttachments(
  from: ComposerThreadTarget | ReadonlyArray<ComposerThreadTarget>,
  to: ComposerThreadTarget,
  ids?: ReadonlySet<string>,
  options?: {
    readonly maxDestinationAttachments?: number;
    readonly capacityScopeTargets?: ReadonlyArray<ComposerThreadTarget>;
    readonly reservedAttachments?: number;
    readonly promptByTarget?: ReadonlyArray<{
      readonly target: ComposerThreadTarget;
      readonly prompt: string;
      readonly removeThreadContextIds?: ReadonlySet<string>;
    }>;
  },
): string[] | "limit" | "storage" | "conflict" {
  const sources = Array.isArray(from) ? from : [from];
  const result = useComposerDraftStore.getState().transferAttachments({
    from: sources,
    to,
    ...(ids !== undefined ? { ids } : {}),
    ...(options?.maxDestinationAttachments !== undefined
      ? { maxDestinationAttachments: options.maxDestinationAttachments }
      : {}),
    ...(options?.capacityScopeTargets !== undefined
      ? { capacityScopeTargets: options.capacityScopeTargets }
      : {}),
    ...(options?.reservedAttachments !== undefined
      ? { reservedAttachments: options.reservedAttachments }
      : {}),
    ...(options?.promptByTarget !== undefined ? { promptByTarget: options.promptByTarget } : {}),
  });
  if (!result.ok) return result.failureReason ?? "storage";
  if (result.unmovedAttachments.length > 0) {
    releaseDraftAttachments(result.unmovedAttachments);
  }
  return result.movedIds;
}

/** The files and images `draft` holds or is still compressing; each takes a send slot. */
function countDraftAttachments(draft: ComposerThreadTarget): number {
  const current = useComposerDraftStore.getState().getComposerDraft(draft);
  return (
    (current?.images.length ?? 0) +
    (current?.files.length ?? 0) +
    countPreparingComposerImages(composerTargetKey(draft))
  );
}

/**
 * An option replaced the question's custom answer, which can be attachments alone, so they
 * leave the question for `target`; left behind, they would be sent with the option.
 * Images still compressing land, under the ids returned, in the thread's own draft. A
 * destination without room for all of them, or unable to save moved photos, moves nothing.
 */
export function setQuestionAttachmentsAside(
  key: DraftId,
  target: ComposerThreadTarget,
  thread: ScopedThreadRef,
): string[] | "limit" | "storage" | "conflict" {
  const movingPreparing = countPreparingComposerImages(key);
  const moving = countDraftAttachments(key);
  for (const draft of [target, thread]) {
    if (countDraftAttachments(draft) + moving > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      return "limit";
    }
    if (movingPreparing > 0) {
      const storedTotal = countComposerAttachmentsIncludingStored([draft]);
      if (storedTotal === null) {
        return "storage";
      }
      if (
        storedTotal + countPreparingComposerImages(composerTargetKey(draft)) + moving >
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS
      ) {
        return "limit";
      }
    }
  }
  const targetPreparing = countPreparingComposerImages(composerTargetKey(target));
  const reservedAttachments =
    targetPreparing +
    (composerTargetKey(target) === composerTargetKey(thread) ? movingPreparing : 0);
  const moved = moveDraftAttachments(key, target, undefined, { reservedAttachments });
  if (typeof moved === "string") {
    return moved;
  }
  const preparingIds = getPreparingComposerImages(key).map(({ id }) => id);
  if (preparingIds.length > 0) movePreparingComposerImagesToThread(key, thread);
  // Downloads in flight hold this slot too; without it they no longer land on the question.
  useQuestionAttachmentPreparation.setState(({ counts }) => {
    const next = { ...counts };
    delete next[key];
    return { counts: next };
  });
  return [...moved, ...preparingIds];
}

function hasRetainedBackupForThread(
  draft: ComposerThreadDraftState,
  threadDraft: ComposerThreadDraftState | null,
): boolean {
  if (draft.persistedAttachments.length === 0 || !threadDraft) {
    return false;
  }
  const liveOnDraft = new Set(draft.images.map((image) => image.id));
  const liveInThread = new Set(threadDraft.images.map((image) => image.id));
  const persistedInThread = new Set(
    threadDraft.persistedAttachments.map((attachment) => attachment.id),
  );
  const nonPersistedInThread = new Set(threadDraft.nonPersistedImageIds);
  return draft.persistedAttachments.some(
    (attachment) =>
      !liveOnDraft.has(attachment.id) &&
      liveInThread.has(attachment.id) &&
      (!persistedInThread.has(attachment.id) || nonPersistedInThread.has(attachment.id)),
  );
}

/** Clears the thread's question attachment drafts for every request outside `pendingRequestIds`. */
function pruneResolvedQuestionAttachmentDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  pendingRequestIds: ReadonlyArray<string>,
  retainedOverflowKeys: ReadonlySet<string> = new Set(),
): void {
  const store = useComposerDraftStore.getState();
  const target = scopeThreadRef(environmentId, threadId);
  const keys = new Set([
    ...Object.keys(store.draftsByThreadKey),
    ...Object.keys(useQuestionAttachmentPreparation.getState().counts),
  ]);
  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  for (const key of resolvedQuestionDraftKeys(keys, prefix, pendingRequestIds)) {
    if (retainedOverflowKeys.has(key)) {
      continue;
    }
    const draft = store.getComposerDraft(DraftId.make(key));
    if (draft && hasRetainedBackupForThread(draft, store.getComposerDraft(target))) {
      continue;
    }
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
): ReadonlySet<string> {
  const answers = usePendingUserInputAnswers.getState();
  const store = useComposerDraftStore.getState();
  const target = scopeThreadRef(environmentId, threadId);
  const currentPrompt = store.getComposerDraft(target)?.prompt ?? "";
  let plannedPrompt = currentPrompt;
  const unansweredCustomAnswers: string[] = [];
  const threadContexts: ThreadContextRecord[] = [];
  for (const requestId of unansweredRequestIds) {
    const drafts = answers[userInputDraftKey(environmentId, threadId, requestId)] ?? {};
    for (const [questionId, { customAnswer }] of Object.entries(drafts)) {
      const nextPrompt = carryDisplacedCustomAnswerIntoPrompt(plannedPrompt, customAnswer);
      if (nextPrompt === plannedPrompt) continue;
      plannedPrompt = nextPrompt;
      unansweredCustomAnswers.push(customAnswer ?? "");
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
  const questionDrafts = Object.entries(store.draftsByThreadKey).filter(
    ([key, draft]) => wasUnanswered(key) && (draft.images.length > 0 || draft.files.length > 0),
  );
  const retainedOverflowKeys = new Set<string>();
  const questionKeys = questionDrafts.map(([key]) => DraftId.make(key));
  if (questionDrafts.some(([, draft]) => draft.images.length > 0 || draft.files.length > 0)) {
    // Persist moved photos and files (and drop sources) before adding unsent text so neither
    // dual-key overhead nor extra prompt bytes can push saved photos over quota.
    const transfer = store.transferAttachments({
      from: questionKeys,
      to: target,
      clearSources: true,
      commitOnStorageFailure: true,
      reservedAttachments: countPreparingComposerImages(composerTargetKey(target)),
    });
    if (transfer.unmovedAttachments.length > 0) {
      releaseDraftAttachments(transfer.unmovedAttachments);
    }
    const nextStore = useComposerDraftStore.getState();
    for (const key of questionKeys) {
      const remaining = nextStore.getComposerDraft(key);
      if (remaining && (remaining.images.length > 0 || remaining.files.length > 0)) {
        retainedOverflowKeys.add(key);
      }
    }
    useQuestionAttachmentPreparation.setState(({ counts }) => {
      const next = { ...counts };
      for (const key of questionKeys) delete next[key];
      return { counts: next };
    });
  }
  if (unansweredCustomAnswers.length > 0) {
    useComposerDraftStore.getState().carryDisplacedAnswers(target, unansweredCustomAnswers, {
      threadContexts,
    });
  }
  return retainedOverflowKeys;
}

// Resolution can come from anywhere: another device, an interrupt, the turn
// ending, or a reload over drafts for requests resolved meanwhile. One listener,
// so unsent answers and their chips are read before their drafts are pruned.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
  const retainedOverflowKeys = returnUnsentAnswersToThreadDraft(
    environmentId,
    threadId,
    unansweredRequestIds,
  );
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
  pruneResolvedQuestionAttachmentDrafts(
    environmentId,
    threadId,
    pendingRequestIds,
    retainedOverflowKeys,
  );
});
