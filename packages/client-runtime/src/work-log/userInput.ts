import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts/providerPolicy";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { mSource, msg, type M } from "gt-i18n";

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function noneSelectedLabel(resolve: M = mSource) {
  return resolve(msg("None selected"));
}

export type QuestionAnswerPart = {
  readonly key: string;
  readonly type: "text" | "quote" | "comment";
  readonly text: string;
};

function questionAnswerParts(text: string): QuestionAnswerPart[] {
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
  const entries = questionAnswerEntries(answer, questions).map(({ noneSelected, ...entry }) => {
    const parts = questionAnswerParts(noneSelected ? noneSelectedLabel(resolve) : entry.text);
    return {
      ...entry,
      text: parts.map((part) => (part.type === "quote" ? `“${part.text}”` : part.text)).join("\n"),
      parts,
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
