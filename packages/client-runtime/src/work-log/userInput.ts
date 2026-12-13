import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
  UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";

export { getQuestionAnswerHistory } from "@t3tools/shared/questionAnswer";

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
    } else if (item.creationSource === "server" && item.runId !== null) {
      hidden.add(question);
      late.set(row, question);
    }
  }
  return { hidden, late, messageIds: questions.keys() };
}

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}
