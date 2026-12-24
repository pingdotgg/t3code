import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  appendUnsentAnswers,
  onThreadRequestsResolved,
  unsentCustomAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as UiAtom from "effect/ui/UiAtom";

import {
  QuestionDraft,
  storedAnswerText,
  withAnswerTranscript,
} from "../../domain/composer/pendingQuestion.ts";
import { PendingQuestion } from "../../model.ts";
import { readDraft, writeDraft } from "./composerDraftFile.ts";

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

// Resolution can come from anywhere, another device or the turn ending, with the thread closed.
const questionsAtom = Atom.family((draftKey: string) =>
  Atom.writable(
    (get): StoredQuestions => {
      get.addFinalizer(
        onThreadRequestsResolved(
          ({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
            if (threadKey({ environmentId, threadId }) !== draftKey) return;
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
