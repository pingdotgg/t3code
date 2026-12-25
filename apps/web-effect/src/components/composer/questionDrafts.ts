import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  appendUnsentAnswers,
  onThreadRequestsResolved,
  questionAttachmentDraftKey,
  questionAttachmentDraftPrefix,
  resolvedQuestionDraftKeys,
  unsentCustomAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as UiAtom from "effect/ui/UiAtom";

import { StoredDraftFile } from "../../domain/composer/composerSchemas.ts";
import {
  QuestionDraft,
  storedAnswerText,
  withAnswerTranscript,
} from "../../domain/composer/pendingQuestion.ts";
import { PendingQuestion, UploadedAttachment } from "../../model.ts";
import { readDraft, savedDraftKeys, writeDraft } from "./composerDraftFile.ts";

/** An open question and the answers given to it so far; null before any. */
export const StoredQuestion = Schema.Struct({
  pending: PendingQuestion,
  draft: Schema.NullOr(QuestionDraft),
});
export type StoredQuestion = typeof StoredQuestion.Type;

type StoredQuestions = Readonly<Record<string, StoredQuestion>>;

const NONE: StoredQuestions = {};

/** Questions that closed unsent: their typed answers, for the thread's draft, in order. */
export const ReturnedQuestion = Schema.Struct({
  requestId: RuntimeRequestId,
  answers: Schema.Array(Schema.String),
});
export type ReturnedQuestion = typeof ReturnedQuestion.Type;

const returnedAtom = Atom.family((_draftKey: string) =>
  Atom.make<ReadonlyArray<ReturnedQuestion>>([]).pipe(Atom.keepAlive),
);

/**
 * apps/web's returnUnsentAnswersToThreadDraft, by the composer draft's key: a question closed by
 * Stop, a provider timeout or a dismissal never sent its answers, so the thread's composer takes
 * them into its draft, with the files given to them, now or once it is there.
 */
export const ReturnedQuestionAnswers = UiAtom.family(returnedAtom, {
  name: "ReturnedQuestionAnswers",
  schema: Schema.Array(ReturnedQuestion),
});

/**
 * apps/web's setPrompt on the thread's draft: the answers are saved at once, so a reload before
 * the thread's composer is back still finds them. A shown composer adds them to its own text.
 */
const saveReturnedAnswers = (draftKey: string, returned: ReadonlyArray<ReturnedQuestion>) => {
  const answers = returned.flatMap((entry) => entry.answers);
  if (answers.length === 0) return;
  const saved = readDraft(draftKey) ?? { text: "", attachments: [] };
  writeDraft(draftKey, { ...saved, text: appendUnsentAnswers(saved.text, answers) });
};

/**
 * A file given to one of an open question's answers: uploaded, with an image's bytes, or not yet,
 * as apps/web's needs-reattach marker.
 */
export const SavedQuestionFile = Schema.Union([
  Schema.Struct({
    questionId: Schema.String,
    uploaded: UploadedAttachment,
    dataUrl: Schema.optional(Schema.String),
  }),
  Schema.Struct({ questionId: Schema.String, marker: StoredDraftFile }),
]);
export type SavedQuestionFile = typeof SavedQuestionFile.Type;

/**
 * apps/web's question attachment drafts: the files given to an open question's answers, saved
 * under each question's own composer-draft key, so they outlive the composer and a reload.
 */
export const readQuestionFiles = (
  environmentId: string,
  threadId: string,
  pending: PendingQuestion,
): ReadonlyArray<SavedQuestionFile> =>
  pending.questions.flatMap((question) => {
    const saved = readDraft(
      questionAttachmentDraftKey(environmentId, threadId, pending.requestId, question.id),
    );
    const uploaded = (saved?.attachments ?? []).map((uploaded): SavedQuestionFile => {
      const dataUrl = saved?.imageBytes?.[uploaded.id];
      return { questionId: question.id, uploaded, ...(dataUrl === undefined ? {} : { dataUrl }) };
    });
    const markers = (saved?.files ?? []).map((marker): SavedQuestionFile => ({
      questionId: question.id,
      marker,
    }));
    return [...uploaded, ...markers];
  });

/** Saves the files given to `pending`'s answers, each question's under its own key. */
export const saveQuestionFiles = (
  environmentId: string,
  threadId: string,
  pending: PendingQuestion,
  files: ReadonlyArray<SavedQuestionFile>,
) => {
  for (const question of pending.questions) {
    const key = questionAttachmentDraftKey(environmentId, threadId, pending.requestId, question.id);
    const mine = files.filter((file) => file.questionId === question.id);
    if (mine.length === 0) {
      if (readDraft(key) !== null) writeDraft(key, null);
      continue;
    }
    const imageBytes = Object.fromEntries(
      mine.flatMap((file) =>
        "marker" in file || file.dataUrl === undefined ? [] : [[file.uploaded.id, file.dataUrl]],
      ),
    );
    const markers = mine.flatMap((file) => ("marker" in file ? [file.marker] : []));
    writeDraft(key, {
      text: "",
      attachments: mine.flatMap((file) => ("marker" in file ? [] : [file.uploaded])),
      ...(Object.keys(imageBytes).length === 0 ? {} : { imageBytes }),
      ...(markers.length === 0 ? {} : { files: markers }),
    });
  }
};

/**
 * apps/web's returnUnsentAnswersToThreadDraft for files: those given to questions that closed
 * unanswered join the thread's saved draft, as many as it has room for; every closed question's
 * own saved files go.
 */
const returnQuestionFiles = (
  draftKey: string,
  environmentId: string,
  threadId: string,
  pendingRequestIds: ReadonlyArray<string>,
  unansweredRequestIds: ReadonlyArray<string>,
) => {
  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const resolved = resolvedQuestionDraftKeys(savedDraftKeys(), prefix, pendingRequestIds);
  if (resolved.length === 0) return;
  const others = new Set(resolvedQuestionDraftKeys(resolved, prefix, unansweredRequestIds));
  const returning = resolved.flatMap((key) => {
    const saved = others.has(key) ? null : readDraft(key);
    return saved === null ? [] : [saved];
  });
  for (const key of resolved) writeDraft(key, null);
  if (returning.length === 0) return;
  const saved = readDraft(draftKey) ?? { text: "", attachments: [] };
  const attachments = [...saved.attachments];
  const files = [...(saved.files ?? [])];
  const imageBytes = { ...saved.imageBytes };
  const held = new Set([...attachments, ...files].map((attachment) => attachment.id));
  let room = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - attachments.length - files.length;
  for (const draft of returning) {
    for (const attachment of draft.attachments) {
      if (room <= 0 || held.has(attachment.id)) continue;
      room -= 1;
      held.add(attachment.id);
      attachments.push(attachment);
      const bytes = draft.imageBytes?.[attachment.id];
      if (bytes !== undefined) imageBytes[attachment.id] = bytes;
    }
    // Files still uploading go as apps/web's markers, to attach again.
    for (const marker of draft.files ?? []) {
      if (room <= 0 || held.has(marker.id)) continue;
      room -= 1;
      held.add(marker.id);
      files.push(marker);
    }
  }
  writeDraft(draftKey, {
    ...saved,
    attachments,
    ...(Object.keys(imageBytes).length === 0 ? {} : { imageBytes }),
    ...(files.length === 0 ? {} : { files }),
  });
};

// Resolution can come from anywhere, another device or the turn ending, with the thread closed.
const questionsAtom = Atom.family((draftKey: string) =>
  Atom.writable(
    (get): StoredQuestions => {
      get.addFinalizer(
        onThreadRequestsResolved(
          ({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
            if (threadKey({ environmentId, threadId }) !== draftKey) return;
            returnQuestionFiles(
              draftKey,
              environmentId,
              threadId,
              pendingRequestIds,
              unansweredRequestIds,
            );
            const current = Option.getOrElse(get.self<StoredQuestions>(), () => NONE);
            const returned = unansweredRequestIds.flatMap((requestId): ReturnedQuestion[] => {
              const entry = current[requestId];
              if (entry === undefined) return [];
              const key = userInputDraftKey(environmentId, threadId, requestId);
              const answers = unsentCustomAnswers(
                { [key]: entry.draft?.answers ?? {} },
                environmentId,
                threadId,
                [requestId],
              );
              return [{ requestId, answers }];
            });
            if (returned.length > 0) {
              saveReturnedAnswers(draftKey, returned);
              get.registry.update(returnedAtom(draftKey), (list) => [...list, ...returned]);
            }
            const kept = Object.entries(current).filter(([requestId]) =>
              pendingRequestIds.some((pending) => pending === requestId),
            );
            if (kept.length !== Object.keys(current).length) get.setSelf(Object.fromEntries(kept));
          },
        ),
      );
      return NONE;
    },
    (ctx, next: StoredQuestions) => ctx.setSelf(next),
  ).pipe(Atom.keepAlive),
);

/**
 * apps/web's pending user-input answer store, by the composer draft's key: the answers given to
 * an open question outlive its composer, until the question is answered or dismissed.
 */
export const PendingQuestionDrafts = UiAtom.family(questionsAtom, {
  name: "PendingQuestionDrafts",
  schema: Schema.Record(Schema.String, StoredQuestion),
});

/**
 * The stored questions with `pending` kept open and the composer's answers to it; a composer
 * that has none yet leaves the stored ones alone.
 */
export const withQuestionDraft = (
  stored: StoredQuestions,
  pending: PendingQuestion,
  draft: QuestionDraft | null,
): StoredQuestions => {
  const mine = draft !== null && draft.requestId === pending.requestId ? draft : null;
  return {
    ...stored,
    [pending.requestId]: { pending, draft: mine ?? stored[pending.requestId]?.draft ?? null },
  };
};

/**
 * Adds a transcript to a still open question's stored answer, for a dictation that finished
 * after its composer left; false when the question is gone or takes no typed answer.
 */
export const addQuestionTranscript = Effect.fn("PendingQuestionDrafts.addTranscript")(function* (
  draftKey: string,
  requestId: RuntimeRequestId,
  questionId: string,
  text: string,
) {
  const registry = yield* AtomRegistry.AtomRegistry;
  const atom = PendingQuestionDrafts.family(draftKey);
  const stored = registry.get(atom);
  const entry = stored[requestId];
  if (entry === undefined) return false;
  const draft = withAnswerTranscript(entry.pending, entry.draft, questionId, text);
  if (draft === null) return false;
  registry.set(atom, { ...stored, [requestId]: { pending: entry.pending, draft } });
  return true;
});

/** A still open question's stored typed answer; null when the question is gone. */
export const readQuestionAnswer = Effect.fn("PendingQuestionDrafts.readAnswer")(function* (
  draftKey: string,
  requestId: RuntimeRequestId,
  questionId: string,
) {
  const registry = yield* AtomRegistry.AtomRegistry;
  const entry = registry.get(PendingQuestionDrafts.family(draftKey))[requestId];
  return entry === undefined ? null : storedAnswerText(entry.pending, entry.draft, questionId);
});
