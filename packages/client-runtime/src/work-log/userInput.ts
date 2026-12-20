import {
  type OrchestrationV2TurnItem,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { getQuestionAnswerText, questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export { getQuestionAnswerText };

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function noneSelectedLabel(resolve: MFunctionType = mFallback) {
  return resolve(msg("None selected"));
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: MFunctionType = mFallback,
) {
  const entries = questionAnswerEntries(answer, questions).map((entry) => ({
    id: entry.id,
    question: entry.question,
    text: entry.noneSelected ? noneSelectedLabel(resolve) : entry.text,
    attachments: entry.attachments,
  }));
  const preview =
    entries
      .map((entry) => entry.text)
      .filter(Boolean)
      .join(" · ") ||
    entries.flatMap((entry) => entry.attachments.map((file) => file.name)).join(", ");
  return { entries, preview: preview.replace(/\s+/g, " ").trim() };
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}
