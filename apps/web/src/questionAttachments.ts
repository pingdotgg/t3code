import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  setPendingUserInputCustomAnswer,
  type PendingUserInputDraftAnswer,
  type PendingUserInputQuestion,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  resolvedQuestionDraftKeys,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { movePendingKeys, pendingKeyOwners } from "./components/chat/pendingKeys";
import {
  type ComposerFileAttachment,
  type ComposerThreadTarget,
  composerTargetKey,
  DraftId,
  questionAttachmentDraftEnvironmentPrefix,
  useComposerDraftStore,
} from "./composerDraftStore";
import {
  cancelPreparingComposerImages,
  countPreparingComposerImages,
  getPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "./components/chat/preparingComposerImages";
import { restoreDraftAttachments } from "./components/chat/restoreDraftAttachments";
import { releaseDraftAttachments } from "./lib/attachmentUploadQueue";
import {
  carryDisplacedCustomAnswerIntoPrompt,
  threadContextsReferencedByAnswer,
} from "./pendingUserInput";
import { hasActiveVoiceInputMatching } from "./speech/voiceInputSession";

/** Edited question answers, keyed by `userInputDraftKey`; suggested answers are not stored. */
export const usePendingUserInputAnswers = create<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>(() => ({}));
export const usePendingUserInputQuestionIndex = create<Record<string, number>>(() => ({}));

// Tracks pending question requests observed open so off-screen voice commits ignore requests
// that resolved after the user switched threads.
const trackedPendingUserInputRequests = new Set<string>();

export function trackPendingUserInputRequest(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
): void {
  trackedPendingUserInputRequests.add(userInputDraftKey(environmentId, threadId, requestId));
}

function pruneResolvedTrackedPendingRequests(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  pendingRequestIds: ReadonlyArray<string>,
): void {
  const threadPrefix = JSON.stringify([environmentId, threadId]).slice(0, -1);
  const pendingKeys = new Set(
    pendingRequestIds.map((requestId) => userInputDraftKey(environmentId, threadId, requestId)),
  );
  for (const key of trackedPendingUserInputRequests) {
    if (key.startsWith(threadPrefix) && !pendingKeys.has(key)) {
      trackedPendingUserInputRequests.delete(key);
    }
  }
}

function isPendingUserInputRequestLive(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
): boolean {
  return trackedPendingUserInputRequests.has(userInputDraftKey(environmentId, threadId, requestId));
}

/** True while any question in `requestId` (or a citation inside it) has an active voice input. */
export function hasActiveVoiceInputForQuestionRequest(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  questions: ReadonlyArray<{ readonly id: string }>,
): boolean {
  const ownerKeys = new Set<string>(
    questions.map((question) =>
      questionAttachmentDraftId(environmentId, threadId, requestId, question.id),
    ),
  );
  const citationPrefixes = [...ownerKeys].map(
    (key) => `${JSON.stringify(["citation", key]).slice(0, -1)},`,
  );
  return hasActiveVoiceInputMatching(
    (ownerKey) =>
      ownerKeys.has(ownerKey) || citationPrefixes.some((prefix) => ownerKey.startsWith(prefix)),
  );
}

/** Reads the stored custom answer (or seeded initial answer) while the request is still pending. */
function readStoredPendingUserInputCustomAnswer(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  question: Pick<PendingUserInputQuestion, "id" | "allowCustomAnswer" | "initialAnswer">,
): string | null {
  if (question.allowCustomAnswer === false) return null;
  if (!isPendingUserInputRequestLive(environmentId, threadId, requestId)) return null;
  const requestKey = userInputDraftKey(environmentId, threadId, requestId);
  const stored = usePendingUserInputAnswers.getState()[requestKey];
  if (stored && Object.hasOwn(stored, question.id)) {
    return stored[question.id]?.customAnswer ?? "";
  }
  return question.initialAnswer ?? "";
}

/** Writes a custom answer into the pending question store while the request is still pending. */
function writeStoredPendingUserInputCustomAnswer(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  question: PendingUserInputQuestion,
  customAnswer: string,
): boolean {
  if (question.allowCustomAnswer === false) return false;
  if (!isPendingUserInputRequestLive(environmentId, threadId, requestId)) return false;
  const requestKey = userInputDraftKey(environmentId, threadId, requestId);
  usePendingUserInputAnswers.setState((existing) => ({
    ...existing,
    [requestKey]: {
      ...existing[requestKey],
      [question.id]: setPendingUserInputCustomAnswer(
        question,
        existing[requestKey]?.[question.id],
        customAnswer,
      ),
    },
  }));
  return true;
}

/** Persistent voice-draft adapter for a pending question answer stored in Zustand. */
export function createPendingUserInputVoicePersistentDraft(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly question: PendingUserInputQuestion;
  readonly questionIndex: number;
  readonly onOpen: () => void;
}) {
  const { environmentId, threadId, requestId, question, questionIndex, onOpen } = input;
  const requestKey = userInputDraftKey(environmentId, threadId, requestId);
  return {
    readStoredText: () =>
      readStoredPendingUserInputCustomAnswer(environmentId, threadId, requestId, question),
    commitStoredText: (text: string) => {
      writeStoredPendingUserInputCustomAnswer(environmentId, threadId, requestId, question, text);
    },
    open: () => {
      usePendingUserInputQuestionIndex.setState((existing) => ({
        ...existing,
        [requestKey]: questionIndex,
      }));
      onOpen();
    },
  };
}

function questionAttachmentDraftPrefix(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${questionAttachmentDraftEnvironmentPrefix(environmentId)}${encodeURIComponent(JSON.stringify(threadId))}-`;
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

// Setting a question's attachments aside or clearing it ends its slot, even when a later
// attachment reopens the same key; work held on the old slot must not land in the new one.
const preparationSlots = new Map<string, object>();
// Where a slot's attachments went when an option or a closed question took them off the question.
const movedSlots = new WeakMap<object, ComposerThreadTarget>();

function markQuestionAttachmentsMoved(key: string, to: ComposerThreadTarget): void {
  const slot = preparationSlots.get(key);
  if (slot) movedSlots.set(slot, to);
}

/** Reserves a question attachment slot for work that lands later, until it is released. */
export function holdQuestionAttachmentPreparation(key: DraftId) {
  let slot = preparationSlots.get(key);
  if (!slot) {
    slot = {};
    preparationSlots.set(key, slot);
  }
  const held = slot;
  let holding = true;
  changeQuestionAttachmentPreparation(key, 1);
  const owns = () => preparationSlots.get(key) === held;
  return {
    owns,
    /** The draft work held on a slot that ended should finish in; null when it was discarded. */
    movedTo: () => movedSlots.get(held) ?? null,
    release: () => {
      if (!holding) return;
      holding = false;
      if (owns()) changeQuestionAttachmentPreparation(key, -1);
    },
  };
}

function endQuestionAttachmentPreparation(key: DraftId): void {
  preparationSlots.delete(key);
  useQuestionAttachmentPreparation.setState(({ counts }) => {
    const next = { ...counts };
    delete next[key];
    return { counts: next };
  });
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
  endQuestionAttachmentPreparation(key);
}

/** Releases each file whose bytes, once read, matched a file its destination already held. */
function releaseRepeatedFiles(
  files: ReadonlyArray<ComposerFileAttachment>,
  comparing: ReadonlyMap<string, Promise<boolean>>,
): void {
  for (const file of files) {
    void comparing.get(file.id)?.then((added) => {
      if (!added) releaseDraftAttachments([file]);
    });
  }
}

/**
 * Moves a draft's files and images (only `ids`, when given) to another draft and returns the
 * ids that arrived, or will once their bytes are read. One the destination has no room for, or
 * already holds a copy of, is released, and a toast names the ones without room. Thread chips stay behind: an answer
 * restored with undo still references them.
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
  const comparing = restoreDraftAttachments(to, images, files);
  releaseRepeatedFiles(files, comparing);
  const destination = useComposerDraftStore.getState().getComposerDraft(to);
  const arrived = new Set([
    ...[...(destination?.images ?? []), ...(destination?.files ?? [])].map(({ id }) => id),
    ...comparing.keys(),
  ]);
  // Only a mounted composer re-serializes images, so carry their saved copies for a reload.
  void store.appendPersistedAttachments(to, images, draft.persistedAttachments);
  releaseDraftAttachments(attachments.filter(({ id }) => !arrived.has(id)));
  store.removeMovedAttachments(from, new Set(attachments.map(({ id }) => id)));
  return attachments.filter(({ id }) => arrived.has(id)).map(({ id }) => id);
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
 * destination without room for all of them would release the rest, so nothing moves: null.
 */
export function setQuestionAttachmentsAside(
  key: DraftId,
  target: ComposerThreadTarget,
  thread: ScopedThreadRef,
): string[] | null {
  const moving = countDraftAttachments(key);
  const preparing = countPreparingComposerImages(key);
  const { getComposerDraft } = useComposerDraftStore.getState();
  const sameDraft = getComposerDraft(target) === getComposerDraft(thread);
  const max = PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
  if (
    countDraftAttachments(target) + (sameDraft ? moving : moving - preparing) > max ||
    countDraftAttachments(thread) + (sameDraft ? moving : preparing) > max
  ) {
    return null;
  }
  const preparingIds = getPreparingComposerImages(key).map(({ id }) => id);
  if (preparingIds.length > 0) movePreparingComposerImagesToThread(key, thread);
  // Downloads in flight hold this slot too; ending it keeps them off the question.
  markQuestionAttachmentsMoved(key, target);
  endQuestionAttachmentPreparation(key);
  return [...moveDraftAttachments(key, target), ...preparingIds];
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
    ...pendingKeyOwners(),
  ]);
  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  for (const key of resolvedQuestionDraftKeys(keys, prefix, pendingRequestIds)) {
    clearQuestionAttachmentDraft(DraftId.make(key));
  }
}

/**
 * A question closed by Stop, a provider timeout or a dismissal never sent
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
  const keyOwners = [...pendingKeyOwners()];
  const otherRequestKeys = new Set(
    resolvedQuestionDraftKeys(
      [...preparingKeys, ...keyOwners, ...Object.keys(store.draftsByThreadKey)],
      threadPrefix,
      unansweredRequestIds,
    ),
  );
  const wasUnanswered = (key: string) => key.startsWith(threadPrefix) && !otherRequestKeys.has(key);
  for (const key of keyOwners.filter(wasUnanswered)) movePendingKeys(key, scopedThreadKey(target));
  for (const key of preparingKeys.filter(wasUnanswered)) {
    movePreparingComposerImagesToThread(key, target);
    markQuestionAttachmentsMoved(key, target);
  }
  const questionDrafts = Object.entries(store.draftsByThreadKey).filter(([key]) =>
    wasUnanswered(key),
  );
  const images = questionDrafts.flatMap(([, draft]) => draft.images);
  const files = questionDrafts.flatMap(([, draft]) => draft.files);
  if (images.length === 0 && files.length === 0) return;
  const comparing = restoreDraftAttachments(target, images, files);
  releaseRepeatedFiles(files, comparing);
  const moved = useComposerDraftStore.getState().getComposerDraft(target);
  const movedIds = new Set([
    ...[...(moved?.images ?? []), ...(moved?.files ?? [])].map(({ id }) => id),
    ...comparing.keys(),
  ]);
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
  pruneResolvedTrackedPendingRequests(environmentId, threadId, pendingRequestIds);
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
