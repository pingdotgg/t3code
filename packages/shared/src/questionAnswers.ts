import type {
  OrchestrationV2UserInputQuestion,
  UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "./composerContextReferences.ts";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

export function getQuestionAnswerText(
  value: unknown,
  question?: Pick<AnsweredQuestion, "options">,
): string {
  if (typeof value === "string") {
    // Options with an explicit value were submitted as that value, not their label.
    const option = question?.options.find((candidate) => candidate.value === value);
    // Answers holding context chips are stored in provider form.
    return option ? option.label : composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, question))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, question) : "";
}

/** Each answered question as an answered question card shows it. */
export function questionAnswerEntries(
  answer: UserInputAttachmentAnswerPayload,
  questions: readonly OrchestrationV2UserInputQuestion[] | undefined,
) {
  const ids = new Set([
    ...Object.keys(answer.questionTextById ?? {}),
    ...Object.keys(answer.answers),
    ...Object.keys(answer.attachmentsByQuestionId),
  ]);
  return Array.from(ids, (id) => {
    const question = questions?.find((candidate) => candidate.id === id);
    const value = answer.answers[id];
    return {
      id,
      question: answer.questionTextById?.[id] || question?.question,
      text: getQuestionAnswerText(value, question),
      optional: question?.required === false,
      // Shown as translated copy, not as the answer's own text.
      noneSelected: Boolean(
        question?.multiSelect && !question.required && Array.isArray(value) && value.length === 0,
      ),
      attachments: answer.attachmentsByQuestionId[id] ?? [],
    };
  });
}
