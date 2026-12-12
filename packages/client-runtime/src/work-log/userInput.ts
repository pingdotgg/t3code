import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { getQuestionAnswerText, questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export { getQuestionAnswerText, questionAnswerEntries };

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: MFunctionType = mFallback,
) {
  const entries = questionAnswerEntries(answer, questions).map((entry) => ({
    id: entry.id,
    question: entry.question,
    text: entry.noneSelected ? resolve(msg("None selected")) : entry.text,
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

export function getQuestionAnswerPreview(
  answer: UserInputAttachmentAnswerPayload,
  questions?: ReadonlyArray<Pick<OrchestrationV2UserInputQuestion, "id" | "options">>,
): string {
  const answers = Object.entries(answer.answers)
    .map(([questionId, value]) =>
      getQuestionAnswerText(
        value,
        questions?.find((candidate) => candidate.id === questionId),
      ),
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
    Object.values(answer.answers).some((value) => Boolean(getQuestionAnswerText(value))) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
