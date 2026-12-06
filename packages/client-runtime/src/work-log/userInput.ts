import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

export function userInputRequestQuestions(
  item: OrchestrationV2TurnItem | undefined,
): ReadonlyArray<AnsweredQuestion> | undefined {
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

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function isTableDelimiterRow(line: string | undefined, columns: number): boolean {
  if (line === undefined) return false;
  const cells = tableCells(line);
  return cells.length === columns && cells.every((cell) => /^:?-+:?$/.test(cell));
}

// Fences per CommonMark: up to 3 spaces, then 3+ backticks or tildes. A closing fence
// uses the opener's character, is at least as long, and has nothing after it.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

// GFM ends a table body at a blank line or at the start of another block: a fence,
// heading, blockquote, list item or thematic break.
const TABLE_BODY_END =
  /^\s*$|^ {0,3}(?:`{3}|~{3}|#{1,6}(?:\s|$)|>|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/;

// A line indented four spaces (or a tab) is indented code, never a table row.
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/;

// Flattened GFM tables read as rows of pipes, so a one-line preview keeps only the prose
// around them, or the header cells when the question is only a table. Fenced code is
// kept as is: pipe rows inside a fence are an example, not a table.
function questionTextForPreview(text: string): string {
  const lines = text.split(/\r?\n/);
  const prose: string[] = [];
  const tableHeaders: string[] = [];
  let fence: string | undefined;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    index += 1;
    if (fence !== undefined) {
      prose.push(line);
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) {
        fence = undefined;
      }
      continue;
    }
    const open = FENCE_OPEN.exec(line)?.[1];
    if (open !== undefined) {
      fence = open;
      prose.push(line);
      continue;
    }
    const header = line.includes("|") && !INDENTED_CODE.test(line) ? tableCells(line) : undefined;
    if (header && isTableDelimiterRow(lines[index], header.length)) {
      tableHeaders.push(...header.filter(Boolean));
      index += 1;
      while (index < lines.length && !TABLE_BODY_END.test(lines[index] ?? "")) index += 1;
      continue;
    }
    prose.push(line);
  }
  return prose.join(" ").replace(/\s+/g, " ").trim() || tableHeaders.join(", ");
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map(questionTextForPreview)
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
  return answers.length > 0 || attachments.length > 0
    ? (answers.length > 0 ? answers.join(" · ") : attachments.join(", "))
        .replace(/\s+/g, " ")
        .trim()
    : getQuestionTextPreview(answer);
}

export function hasQuestionAnswer(answer: UserInputAttachmentAnswerPayload): boolean {
  return (
    Object.values(answer.answers).some((value) => getQuestionAnswerText(value)) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
