import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";
import { mSource, msg, type M } from "gt-i18n";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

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

export type QuestionAnswerPart = {
  readonly key: string;
  readonly type: "text" | "quote" | "comment";
  readonly text: string;
};

export function questionAnswerParts(text: string): QuestionAnswerPart[] {
  const citations = collectAssistantCitations(text);
  if (citations.length === 0) return text ? [{ key: "text-0", type: "text", text }] : [];
  const parts: QuestionAnswerPart[] = [];
  const push = (type: QuestionAnswerPart["type"], value: string | undefined, offset: number) => {
    const trimmed = value?.trim();
    if (trimmed) parts.push({ key: `${type}-${offset}`, type, text: trimmed });
  };
  let cursor = 0;
  for (const { citation, start, end } of citations) {
    push("text", text.slice(cursor, start), cursor);
    push("quote", citation.text, start);
    push("comment", citation.comment, start);
    cursor = end;
  }
  push("text", text.slice(cursor), cursor);
  return parts;
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: M = mSource,
) {
  const ids = new Set([
    ...Object.keys(answer.questionTextById ?? {}),
    ...Object.keys(answer.answers),
    ...Object.keys(answer.attachmentsByQuestionId),
  ]);
  const entries = Array.from(ids, (id) => {
    const question = questions?.find((candidate) => candidate.id === id);
    const value = answer.answers[id];
    const parts = questionAnswerParts(
      question?.multiSelect && !question.required && Array.isArray(value) && value.length === 0
        ? resolve(msg("None selected"))
        : getQuestionAnswerText(value, question),
    );
    return {
      id,
      question: answer.questionTextById?.[id] || question?.question,
      text: parts.map((part) => (part.type === "quote" ? `“${part.text}”` : part.text)).join("\n"),
      parts,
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
