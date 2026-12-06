import type {
  PreviewAnnotationContextRecord,
  PreviewAnnotationPayload,
  ReviewCommentContextRecord,
  ThreadContextRecord,
  UserInputQuestion,
} from "@t3tools/contracts";
import {
  projectComposerContextForProvider,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import {
  buildPendingUserInputAnswers,
  normalizeSelectedOptionValues,
  resolvePendingUserInputAnswer,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";

import { collectInlineContextIds } from "./lib/composerContextReferences";
import {
  previewAnnotationContextRecord,
  reviewCommentContextRecord,
} from "./lib/composerContextRecords";
import type { ReviewCommentContext } from "./reviewCommentContext";

type AnswerContextRecord =
  | ThreadContextRecord
  | ReviewCommentContextRecord
  | PreviewAnnotationContextRecord;

// Diff comments and preview annotations land in the thread draft even when their chip is in an answer.
export function answerContextRecords(
  questionDraft: { threadContexts: ReadonlyArray<ThreadContextRecord> } | null | undefined,
  threadDraft:
    | {
        reviewComments: ReadonlyArray<ReviewCommentContext>;
        previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
      }
    | null
    | undefined,
): AnswerContextRecord[] {
  return [
    ...(questionDraft?.threadContexts ?? []),
    ...(threadDraft?.reviewComments ?? []).map(reviewCommentContextRecord),
    ...(threadDraft?.previewAnnotations ?? []).map((annotation) =>
      previewAnnotationContextRecord(annotation),
    ),
  ];
}

export function projectPendingUserInputAnswer(
  answer: unknown,
  records: ReadonlyArray<AnswerContextRecord>,
) {
  if (typeof answer !== "string" || records.length === 0) return answer;
  const recordsById = new Map(records.map((record) => [record.contextId, record]));
  return replaceComposerContextReferences(answer, (reference) => {
    const record = recordsById.get(reference.contextId);
    if (record?.kind !== reference.kind) return reference.source;
    return record.kind === "thread"
      ? formatThreadLink(record, reference.label)
      : projectComposerContextForProvider({ text: reference.source, records: [record] });
  });
}

// Question drafts retain deleted chip records for undo; only transfer referenced records.
export function threadContextsReferencedByAnswer(
  answer: string,
  threadContexts: ReadonlyArray<ThreadContextRecord>,
) {
  const referencedIds = new Set(collectInlineContextIds(answer));
  return threadContexts.filter((record) => referencedIds.has(record.contextId));
}

export interface PendingUserInputProgress<Q extends UserInputQuestion = UserInputQuestion> {
  questionIndex: number;
  activeQuestion: Q | null;
  activeDraft: PendingUserInputDraftAnswer | undefined;
  selectedOptionValues: ReadonlyArray<string>;
  customAnswer: string;
  resolvedAnswer: PendingUserInputAnswer | null;
  usingCustomAnswer: boolean;
  answeredQuestionCount: number;
  isLastQuestion: boolean;
  isComplete: boolean;
  canAdvance: boolean;
}

const DISPLACED_ANSWER_SEPARATOR = "\n\n";

export interface DisplacedAnswerBlock {
  readonly text: string;
  readonly fileReferences?: ReadonlyArray<string>;
}

function isBoundaryWhitespace(char: string | undefined): boolean {
  return char === undefined || char === " " || char === "\n" || char === "\t" || char === "\r";
}

function normalizeDisplacedAnswerBlock(
  entry: string | DisplacedAnswerBlock,
  prompt: string,
): { readonly text: string; readonly fileReferences: ReadonlyArray<string> } {
  if (typeof entry === "string") {
    return { text: entry.trim(), fileReferences: [] };
  }
  return {
    text: entry.text.trim(),
    fileReferences: (entry.fileReferences ?? [])
      .map((reference) => reference.trim())
      .filter((reference) => reference.length > 0 && prompt.includes(reference)),
  };
}

function peelDisplacedBlockFromEnd(
  prompt: string,
  block: { readonly text: string; readonly fileReferences: ReadonlyArray<string> },
): string | null {
  let current = prompt;
  if (block.text.length > 0) {
    if (!current.endsWith(block.text)) return null;
    current = current.slice(0, current.length - block.text.length);
    if (current.length === 0) {
      return block.fileReferences.length === 0 ? "" : null;
    }
    if (!current.endsWith(DISPLACED_ANSWER_SEPARATOR)) return null;
    current = current.slice(0, current.length - DISPLACED_ANSWER_SEPARATOR.length);
  } else if (block.fileReferences.length > 0 && current.endsWith(" ")) {
    current = current.slice(0, -1);
  }
  if (block.fileReferences.length > 0) {
    const references = block.fileReferences.join(" ");
    if (!current.endsWith(references)) return null;
    current = current.slice(0, current.length - references.length);
    if (current.length === 0) return "";
    if (!isBoundaryWhitespace(current[current.length - 1])) return null;
    if (current.endsWith(" ")) {
      current = current.slice(0, -1);
    }
  }
  return current;
}

function applyDisplacedBlockToPrompt(
  prompt: string,
  block: { readonly text: string; readonly fileReferences: ReadonlyArray<string> },
): string {
  let result = prompt;
  if (block.fileReferences.length > 0) {
    const needsLeadingSpace = result.length > 0 && !isBoundaryWhitespace(result[result.length - 1]);
    result = `${result}${needsLeadingSpace ? " " : ""}${block.fileReferences.join(" ")} `;
  }
  if (block.text.length > 0) {
    result = carryDisplacedCustomAnswerIntoPrompt(result, block.text);
  }
  return result;
}

export function carryDisplacedCustomAnswerIntoPrompt(
  prompt: string,
  customAnswer: string | undefined,
): string {
  const displaced = customAnswer?.trim() ?? "";
  if (displaced.length === 0) {
    return prompt;
  }
  if (prompt.trim().length === 0) {
    return displaced;
  }
  return `${prompt.trimEnd()}${DISPLACED_ANSWER_SEPARATOR}${displaced}`;
}

/**
 * Takes set-aside answer text (and its associated inline file references) back out of the thread
 * draft once it is the answer again. `laterDisplaced` is what was set aside after it, in order:
 * together they locate this copy, so equal text inside another answer or the user's own draft is
 * never the one removed, and later displaced answers keep their file references intact.
 */
export function withdrawDisplacedCustomAnswerFromPrompt(
  prompt: string,
  displaced: string | DisplacedAnswerBlock,
  laterDisplaced: ReadonlyArray<string | DisplacedAnswerBlock> = [],
): string {
  const target = normalizeDisplacedAnswerBlock(displaced, prompt);
  if (target.text.length === 0 && target.fileReferences.length === 0) return prompt;
  const later = laterDisplaced
    .map((entry) => normalizeDisplacedAnswerBlock(entry, prompt))
    .filter((entry) => entry.text.length > 0 || entry.fileReferences.length > 0);
  let base: string | null = prompt;
  for (let index = later.length - 1; index >= 0; index -= 1) {
    base = peelDisplacedBlockFromEnd(base, later[index]!);
    if (base === null) return prompt;
  }
  base = peelDisplacedBlockFromEnd(base, target);
  if (base === null) return prompt;
  let nextPrompt = base;
  for (const block of later) {
    nextPrompt = applyDisplacedBlockToPrompt(nextPrompt, block);
  }
  return nextPrompt;
}

function countAnsweredPendingUserInputQuestions(
  questions: ReadonlyArray<UserInputQuestion>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
): number {
  return questions.reduce((count, question) => {
    return resolvePendingUserInputAnswer(question, draftAnswers[question.id]) !== null
      ? count + 1
      : count;
  }, 0);
}

export function derivePendingUserInputProgress<Q extends UserInputQuestion>(
  questions: ReadonlyArray<Q>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
  questionIndex: number,
): PendingUserInputProgress<Q> {
  const normalizedQuestionIndex =
    questions.length === 0 ? 0 : Math.max(0, Math.min(questionIndex, questions.length - 1));
  const activeQuestion = questions[normalizedQuestionIndex] ?? null;
  const activeDraft = activeQuestion ? draftAnswers[activeQuestion.id] : undefined;
  const resolvedAnswer = activeQuestion
    ? resolvePendingUserInputAnswer(activeQuestion, activeDraft)
    : null;
  const customAnswer =
    activeQuestion?.allowCustomAnswer === false ? "" : (activeDraft?.customAnswer ?? "");
  const answeredQuestionCount = countAnsweredPendingUserInputQuestions(questions, draftAnswers);
  const isLastQuestion =
    questions.length === 0 ? true : normalizedQuestionIndex >= questions.length - 1;

  return {
    questionIndex: normalizedQuestionIndex,
    activeQuestion,
    activeDraft,
    selectedOptionValues: activeQuestion
      ? normalizeSelectedOptionValues(activeQuestion, activeDraft?.selectedOptionValues)
      : [],
    customAnswer,
    resolvedAnswer,
    usingCustomAnswer:
      (activeQuestion?.initialAnswer !== undefined ? customAnswer : customAnswer.trim()).length > 0,
    answeredQuestionCount,
    isLastQuestion,
    isComplete: buildPendingUserInputAnswers(questions, draftAnswers) !== null,
    canAdvance:
      activeQuestion !== null &&
      buildPendingUserInputAnswers([activeQuestion], draftAnswers) !== null,
  };
}
