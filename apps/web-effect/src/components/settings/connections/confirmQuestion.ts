import type { Question } from "../../../ui/ConfirmDialog.ts";

// Translated questions may end in a full-width mark.
const QUESTION_MARK = /[?？]/;

/**
 * apps/web's ConfirmDialogHost copy: the line ending in a question mark is the title, the rest
 * its description, so one translated message keeps both.
 */
export function confirmQuestion(message: string, destructive: boolean): Question {
  const lines = message.trim().split("\n");
  const index = lines.findIndex((line) => QUESTION_MARK.test(line.trim().slice(-1)));
  if (index < 0) return { title: message.trim(), destructive };
  const description = lines
    .filter((_, line) => line !== index)
    .join("\n")
    .trim();
  return {
    title: lines[index]?.trim() ?? message.trim(),
    ...(description.length > 0 ? { description } : {}),
    destructive,
  };
}
