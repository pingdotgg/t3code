import {
  type OrchestrationV2TurnItem,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import type { PastedSecretParts } from "@t3tools/shared/pastedSecretReferences";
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
  return {
    entries,
    preview: preview.replace(/\s+/g, " ").trim(),
    /** The preview cut at its saved keys, for a client that draws them; null when it holds none. */
    previewParts: entries.some((entry) => entry.parts) ? answerPreviewParts(entries) : null,
  };
}

function answerPreviewParts(
  entries: ReadonlyArray<{ readonly text: string; readonly parts: PastedSecretParts | null }>,
) {
  const parts: PastedSecretParts = [];
  for (const entry of entries) {
    if (!entry.text) continue;
    for (const part of [parts.length ? " · " : "", ...(entry.parts ?? [entry.text])]) {
      const last = parts.at(-1);
      if (typeof part !== "string") parts.push(part);
      else if (typeof last === "string") parts[parts.length - 1] = last + part;
      else if (part) parts.push(part);
    }
  }
  // One line, as the preview is: runs of whitespace read as a space, and none at either end.
  return parts
    .map((part, index) => {
      if (typeof part !== "string") return part;
      const line = part.replace(/\s+/g, " ");
      return index === 0 ? line.trimStart() : index === parts.length - 1 ? line.trimEnd() : line;
    })
    .filter(Boolean);
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}
