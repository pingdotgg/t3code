import {
  buildPendingUserInputAnswers,
  normalizeSelectedOptionValues,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import { seedUserInputDraftAnswers } from "@t3tools/client-runtime/state/thread-requests";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import {
  type ComposerContextRecord,
  type PreviewAnnotationContextRecord,
  type ReviewCommentContextRecord,
  type TerminalContextRecord,
  type ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  projectComposerContextForProvider,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Schema from "effect/Schema";

import type { PendingQuestion, QuestionAnswers, UserInputQuestion } from "../../model.ts";

export const QuestionDraftAnswer = Schema.Struct({
  selectedOptionValues: Schema.optionalKey(Schema.Array(Schema.String)),
  customAnswer: Schema.optionalKey(Schema.String),
});
export type QuestionDraftAnswer = typeof QuestionDraftAnswer.Type;

/**
 * The answers being given to one request. It names its request, so a draft left from an earlier
 * question is ignored rather than reset when the next one arrives.
 */
export const QuestionDraft = Schema.Struct({
  requestId: RuntimeRequestId,
  index: Schema.Number,
  answers: Schema.Record(Schema.String, QuestionDraftAnswer),
  /** The question whose options are folded away. */
  collapsed: Schema.NullOr(Schema.String),
  /** The caret in the typed answer; null puts it at the end. */
  cursor: Schema.NullOr(Schema.Number),
});
export type QuestionDraft = typeof QuestionDraft.Type;

/** apps/web's derivePendingUserInputProgress, over a draft that may belong to another request. */
export interface QuestionProgress {
  readonly pending: PendingQuestion;
  readonly draft: QuestionDraft;
  readonly question: UserInputQuestion;
  readonly customAnswer: string;
  readonly selected: ReadonlyArray<string>;
  readonly isLast: boolean;
  readonly canAdvance: boolean;
  readonly answers: QuestionAnswers | null;
}

const draftFor = (pending: PendingQuestion, draft: QuestionDraft | null): QuestionDraft =>
  draft !== null && draft.requestId === pending.requestId
    ? draft
    : { requestId: pending.requestId, index: 0, answers: {}, collapsed: null, cursor: null };

export function questionProgress(
  pending: PendingQuestion | null | undefined,
  stored: QuestionDraft | null,
): QuestionProgress | null {
  if (pending == null || pending.questions.length === 0) return null;
  const draft = draftFor(pending, stored);
  const answers: Record<string, QuestionDraftAnswer> = seedUserInputDraftAnswers(
    pending.questions,
    draft.answers,
  );
  const index = Math.max(0, Math.min(draft.index, pending.questions.length - 1));
  const question = pending.questions[index];
  if (question === undefined) return null;
  const active = answers[question.id];
  return {
    pending,
    draft: { ...draft, index, answers },
    question,
    customAnswer: question.allowCustomAnswer === false ? "" : (active?.customAnswer ?? ""),
    selected:
      (active?.customAnswer?.trim() ?? "").length > 0
        ? []
        : normalizeSelectedOptionValues(question, active?.selectedOptionValues),
    isLast: index >= pending.questions.length - 1,
    canAdvance: buildPendingUserInputAnswers([question], answers) !== null,
    answers: buildPendingUserInputAnswers(pending.questions, answers),
  };
}

/** The draft after `value` was picked: one choice, or one more of several. */
export const pickOption = (progress: QuestionProgress, value: string): QuestionDraft => ({
  ...progress.draft,
  answers: {
    ...progress.draft.answers,
    [progress.question.id]: togglePendingUserInputOptionSelection(
      progress.question,
      progress.draft.answers[progress.question.id],
      value,
    ),
  },
  cursor: 0,
});

/** The draft with the active question's typed answer. */
export const typeAnswer = (
  progress: QuestionProgress,
  text: string,
  cursor: number | null,
): QuestionDraft => ({
  ...progress.draft,
  answers: {
    ...progress.draft.answers,
    [progress.question.id]: setPendingUserInputCustomAnswer(
      progress.question,
      progress.draft.answers[progress.question.id],
      text,
    ),
  },
  cursor,
});

/** One question's typed answer in a stored draft, its suggested answer until edited. */
export function storedAnswerText(
  pending: PendingQuestion,
  stored: QuestionDraft | null,
  questionId: string,
): string | null {
  const question = pending.questions.find((entry) => entry.id === questionId);
  if (question === undefined || question.allowCustomAnswer === false) return null;
  const answers: Record<string, QuestionDraftAnswer> = seedUserInputDraftAnswers(
    pending.questions,
    draftFor(pending, stored).answers,
  );
  return answers[questionId]?.customAnswer ?? "";
}

/**
 * The stored draft with a transcript added to the end of one question's typed answer, as
 * apps/web's off-screen voice commit does; null when that question takes no typed answer.
 */
export function withAnswerTranscript(
  pending: PendingQuestion,
  stored: QuestionDraft | null,
  questionId: string,
  text: string,
): QuestionDraft | null {
  const question = pending.questions.find((entry) => entry.id === questionId);
  const answer = storedAnswerText(pending, stored, questionId);
  if (question === undefined || answer === null) return null;
  const draft = draftFor(pending, stored);
  const spacer = answer.length > 0 && !/\s$/.test(answer) ? " " : "";
  return {
    ...draft,
    answers: {
      ...draft.answers,
      [questionId]: setPendingUserInputCustomAnswer(
        question,
        seedUserInputDraftAnswers(pending.questions, draft.answers)[questionId],
        `${answer}${spacer}${text}`,
      ),
    },
  };
}

export const moveToQuestion = (progress: QuestionProgress, index: number): QuestionDraft => ({
  ...progress.draft,
  index: Math.max(0, Math.min(index, progress.pending.questions.length - 1)),
  cursor: null,
});

const DISPLACED_ANSWER_SEPARATOR = "\n\n";

/** apps/web carryDisplacedCustomAnswerIntoPrompt: typed text an option replaced joins the draft. */
export function carryDisplacedAnswer(prompt: string, displaced: string): string {
  const text = displaced.trim();
  if (text.length === 0) return prompt;
  if (prompt.trim().length === 0) return text;
  return `${prompt.trimEnd()}${DISPLACED_ANSWER_SEPARATOR}${text}`;
}

/**
 * apps/web withdrawDisplacedCustomAnswerFromPrompt: undo put set-aside text back into the answer,
 * so it leaves the draft's end again, keeping any set aside after it; otherwise it would be sent
 * twice. The draft is unchanged when its end no longer holds that text.
 */
export function withdrawDisplacedAnswer(
  prompt: string,
  displaced: string,
  laterDisplaced: ReadonlyArray<string> = [],
): string {
  const text = displaced.trim();
  if (text.length === 0) return prompt;
  const later = laterDisplaced.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  const suffix = [text, ...later].join(DISPLACED_ANSWER_SEPARATOR);
  if (!prompt.endsWith(suffix)) return prompt;
  const before = prompt.slice(0, prompt.length - suffix.length);
  const after = later.join(DISPLACED_ANSWER_SEPARATOR);
  if (before.length === 0) return after;
  if (!before.endsWith(DISPLACED_ANSWER_SEPARATOR)) return prompt;
  return after.length === 0 ? before.slice(0, -DISPLACED_ANSWER_SEPARATOR.length) : before + after;
}

/**
 * apps/web's projectPendingUserInputAnswer: answers carry text, so a thread chip goes as a link
 * to the thread, and a diff comment, preview annotation or terminal chip with its own text.
 */
export function projectQuestionAnswers(
  answers: QuestionAnswers,
  records: ReadonlyArray<ComposerContextRecord>,
): QuestionAnswers {
  const recordsById = new Map(
    records
      .filter(
        (
          record,
        ): record is
          | ThreadContextRecord
          | ReviewCommentContextRecord
          | PreviewAnnotationContextRecord
          | TerminalContextRecord =>
          record.kind === "thread" ||
          record.kind === "review-comment" ||
          record.kind === "preview-annotation" ||
          record.kind === "terminal",
      )
      .map((record) => [record.contextId, record] as const),
  );
  if (recordsById.size === 0) return answers;
  const project = (answer: string) =>
    replaceComposerContextReferences(answer, (reference) => {
      const record = recordsById.get(reference.contextId);
      if (record === undefined || record.kind !== reference.kind) return reference.source;
      if (record.kind === "thread") {
        return formatThreadLink(record, reference.label);
      }
      return projectComposerContextForProvider({ text: reference.source, records: [record] });
    });
  return Object.fromEntries(
    Object.entries(answers).map(([id, answer]) => [
      id,
      typeof answer === "string" ? project(answer) : answer,
    ]),
  );
}
