import {
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "./composerContextReferences.ts";
import { mFallback, msg, type M } from "gt-i18n";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function getQuestionAnswerText(
  value: unknown,
  question?: Pick<OrchestrationV2UserInputQuestion, "options">,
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

export const noneSelectedMessage = msg("None selected");

export function getQuestionAnswerEntries(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined,
  noneSelectedLabel = mFallback(noneSelectedMessage),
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
      text:
        question?.multiSelect && !question.required && Array.isArray(value) && value.length === 0
          ? noneSelectedLabel
          : getQuestionAnswerText(value, question),
      attachments: answer.attachmentsByQuestionId[id] ?? [],
    };
  });
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined,
  resolve: M = mFallback,
) {
  const entries = getQuestionAnswerEntries(answer, questions, resolve(noneSelectedMessage));
  const preview =
    entries
      .map((entry) => entry.text)
      .filter(Boolean)
      .join(" · ") ||
    entries.flatMap((entry) => entry.attachments.map((file) => file.name)).join(", ");
  return { entries, preview: preview.replace(/\s+/g, " ").trim() };
}
