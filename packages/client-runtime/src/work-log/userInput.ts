import {
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";
import { mFallback, msg, type M } from "gt-i18n";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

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

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: M = mFallback,
) {
  const ids = new Set([
    ...Object.keys(answer.questionTextById ?? {}),
    ...Object.keys(answer.answers),
    ...Object.keys(answer.attachmentsByQuestionId),
  ]);
  const entries = Array.from(ids, (id) => {
    const question = questions?.find((candidate) => candidate.id === id);
    const value = answer.answers[id];
    return {
      id,
      question: answer.questionTextById?.[id] || question?.question,
      text:
        question?.multiSelect && !question.required && Array.isArray(value) && value.length === 0
          ? resolve(msg("None selected"))
          : getQuestionAnswerText(value, question),
      attachments: answer.attachmentsByQuestionId[id] ?? [],
    };
  });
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
