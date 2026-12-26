import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts/providerPolicy";
import { splitPastedSecrets, withPastedSecretNames } from "@t3tools/shared/pastedSecretReferences";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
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
  const answered = questionAnswerEntries(answer, questions).map(
    ({ noneSelected, source, text, ...entry }) => {
      const label = noneSelected ? noneSelectedLabel(resolve) : undefined;
      return { ...entry, text: label ?? text, source: label ?? source };
    },
  );
  const entries = answered.map(({ source, ...entry }) => ({
    ...entry,
    parts: splitPastedSecrets(source),
  }));
  const joined = (
    answered
      .map((entry) => entry.source)
      .filter(Boolean)
      .join(" · ") ||
    entries.flatMap((entry) => entry.attachments.map((file) => file.name)).join(", ")
  ).trim();
  return {
    entries,
    preview: withPastedSecretNames(joined).replace(/\s+/g, " "),
    previewParts: splitPastedSecrets(joined).map((part) =>
      typeof part === "string" ? part.replace(/\s+/g, " ") : part,
    ),
  };
}

/** An answer's text split around its saved keys; clients draw each key as a lock chip. */
export type QuestionAnswerParts = ReturnType<typeof getQuestionAnswerHistory>["previewParts"];

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}
