import type { OrchestrationV2TurnItem } from "@t2code/contracts/orchestrationV2";
import type { UserInputAttachmentAnswerPayload } from "@t2code/contracts/providerPolicy";
import { questionAnswerEntries } from "@t2code/shared/questionAnswers";
import { mSource, msg, type M } from "gt-i18n";

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function noneSelectedLabel(resolve: M = mSource) {
  return resolve(msg("None selected"));
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: M = mSource,
) {
  const entries = questionAnswerEntries(answer, questions).map(({ noneSelected, ...entry }) => ({
    ...entry,
    text: noneSelected ? noneSelectedLabel(resolve) : entry.text,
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
  questions?: ReadonlyArray<AnsweredQuestion>,
): string {
  const answers = Object.entries(answer.answers)
    .map(([questionId, value]) =>
      getQuestionAnswerText(
        value,
        questions?.find((question) => question.id === questionId),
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
    Object.values(answer.answers).some((value) => getQuestionAnswerText(value)) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
