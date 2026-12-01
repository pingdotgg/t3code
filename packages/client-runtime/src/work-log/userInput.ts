import {
  type OrchestrationV2TurnItem,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";

type QuestionOptions = ReadonlyArray<{
  readonly label: string;
  readonly value?: string | undefined;
}>;
export type AnsweredQuestions = ReadonlyArray<{
  readonly id: string;
  readonly options: QuestionOptions;
}>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function getAnsweredQuestions(item: OrchestrationV2TurnItem | undefined): AnsweredQuestions {
  return item?.type === "user_input_request" ? item.questions : [];
}

export function getQuestionOptions(
  questions: AnsweredQuestions,
  questionId: string,
): QuestionOptions {
  return questions.find((question) => question.id === questionId)?.options ?? [];
}

// Match submitted option values using the same precedence as pendingUserInput:
// exact provider `value` first, then trimmed `label` for valueless options.
function findMatchingOption(options: QuestionOptions, value: string) {
  const byValue = options.find((candidate) => candidate.value === value);
  if (byValue) return byValue;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return options.find(
    (candidate) => candidate.value === undefined && candidate.label.trim() === trimmed,
  );
}

// Some providers submit opaque option values (e.g. "1"), so show the option's label instead.
export function getQuestionAnswerText(value: unknown, options: QuestionOptions = []): string {
  if (typeof value === "string") {
    const option = findMatchingOption(options, value);
    // Answers holding context chips are stored in provider form.
    return option ? option.label : composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, options))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, options) : "";
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}

export function getQuestionAnswerPreview(
  answer: UserInputAttachmentAnswerPayload,
  questions: AnsweredQuestions = [],
): string {
  const answers = Object.entries(answer.answers)
    .map(([questionId, value]) =>
      getQuestionAnswerText(value, getQuestionOptions(questions, questionId)),
    )
    .filter(Boolean);
  const attachments = Object.values(answer.attachmentsByQuestionId)
    .flat()
    .map((attachment) => attachment.name);
  return (
    answers.length > 0
      ? answers.join(" · ")
      : attachments.length > 0
        ? attachments.join(", ")
        : Object.values(answer.questionTextById ?? {}).join(" · ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function hasQuestionAnswer(answer: UserInputAttachmentAnswerPayload): boolean {
  return (
    Object.values(answer.answers).some((value) => getQuestionAnswerText(value)) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
