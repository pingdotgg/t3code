import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts/providerPolicy";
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
  return { entries, preview: preview.replace(/\s+/g, " ").trim() };
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}

export type AnsweredQuestionItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_input_request" }
>;

/** One question and its answer, as an answer sent as a message holds them. */
export interface QuestionReplyPart {
  readonly id: string;
  readonly question: string;
  /** Empty when only files answered the question. */
  readonly answer: string;
}

/**
 * Splits an answer sent as a message back into its questions and answers, mirroring how
 * `Orchestrator.ts` writes `async-answer:` messages. Undefined when the message no longer says
 * what was answered, as after an edit in the queue.
 */
export function splitQuestionReply(
  text: string,
  { questions, questionAnswer }: AnsweredQuestionItem,
): ReadonlyArray<QuestionReplyPart> | undefined {
  if (questionAnswer === undefined) return undefined;
  const split = (live: boolean) => {
    const parts = questions.flatMap(({ id, question, options, multiSelect, required }) => {
      const value = questionAnswer.answers[id];
      const hasFiles = (questionAnswer.attachmentsByQuestionId[id]?.length ?? 0) > 0;
      const label = (entry: string) =>
        options.find((option) => option.value === entry)?.label ?? entry;
      let answer: string | undefined;
      if (Array.isArray(value)) {
        if (value.length === 0 && multiSelect === true && required !== true && !live) {
          answer = "None selected";
        } else if (value.length > 0 && value.every(isReplyText)) {
          answer = value.map(label).join(", ").trim();
        }
      } else if (
        typeof value === "string" &&
        (isReplyText(value) ||
          (!(value === "" && hasFiles) && options.some((option) => option.value === value)))
      ) {
        answer = label(value).trim();
      }
      if (answer === undefined && (live || !hasFiles)) return [];
      return [{ id, question, answer: answer ?? "" }];
    });
    const reply = parts
      .map(({ question, answer }) => (answer ? `${question}\n${answer}` : question))
      .join("\n\n");
    return parts.length > 0 && reply === text ? parts : undefined;
  };
  // An answer given while its turn waited leaves out the questions with nothing chosen.
  return split(false) ?? split(true);
}

const isReplyText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

type FeedRows = ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
type AnsweredQuestions = ReadonlyMap<string, AnsweredQuestionItem>;

const NO_QUESTIONS: AnsweredQuestions = new Map();
const hiddenQuestions = new WeakMap<FeedRows, AnsweredQuestions>();

/**
 * Remembers the answered questions that `shown`, filtered from `all`, leaves out. Kept beside
 * the array, so every cache keyed on that array stays right.
 */
export function rememberHiddenQuestions(
  shown: FeedRows,
  all: FeedRows,
  isShown: (row: OrchestrationV2ProjectedTurnItem) => boolean,
) {
  let hidden: Map<string, AnsweredQuestionItem> | undefined;
  for (const row of all) {
    const { item } = row;
    if (item.type === "user_input_request" && item.questionAnswer && !isShown(row)) {
      hidden ??= new Map();
      hidden.set(`async-answer:${item.questionAnswer.requestId}`, item);
    }
  }
  if (hidden) hiddenQuestions.set(shown, hidden);
}

/** The answered questions a filtered feed leaves out, by the id of the message answering each. */
export function hiddenAnsweredQuestions(rows: FeedRows) {
  return hiddenQuestions.get(rows) ?? NO_QUESTIONS;
}
