import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts/providerPolicy";
import { isUneditedQuestionReply, questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { mSource, msg, type M } from "gt-i18n";

// Keep the message as the later run's navigation and search target, but show the
// question there. A page containing only one half must still show that half.
export function indexQuestionAnswers(rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) {
  const questions = new Map<string, OrchestrationV2ProjectedTurnItem>();
  const replies = [];
  for (const row of rows) {
    const { item } = row;
    if (item.type === "user_input_request" && item.questionAnswer) {
      questions.set(`async-answer:${item.questionAnswer.requestId}`, row);
    } else if (
      item.type === "user_message" &&
      item.messageId.startsWith("async-answer:") &&
      !(item.inputIntent === "queued_turn" && item.status === "pending")
    ) {
      replies.push({ row, item });
    }
  }
  const hidden = new Set<OrchestrationV2ProjectedTurnItem>();
  const late = new Map<OrchestrationV2ProjectedTurnItem, OrchestrationV2ProjectedTurnItem>();
  for (const { row, item } of replies) {
    const question = questions.get(item.messageId);
    if (!question || question.sourceThreadId !== row.sourceThreadId) continue;
    if (question.item.runId === item.runId) {
      hidden.add(row);
    } else if (
      item.runId !== null &&
      question.item.type === "user_input_request" &&
      question.item.questionAnswer &&
      isUneditedQuestionReply(item.text, question.item.questionAnswer, question.item.questions)
    ) {
      hidden.add(question);
      late.set(row, question);
    }
  }
  return { hidden, late, messageIds: questions.keys() };
}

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
