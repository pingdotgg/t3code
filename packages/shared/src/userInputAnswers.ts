import type {
  OrchestrationMessageContext,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "./composerContextReferences.ts";

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;
type Message = {
  readonly id?: string | undefined;
  readonly text: string;
  readonly context?: Pick<OrchestrationMessageContext, "userInputAnswer"> | undefined;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function userInputAnswerDisplayText(message: Message): string {
  const answer = message.context?.userInputAnswer;
  return answer && message.id === `async-answer:${answer.requestId}`
    ? composerContextProviderTextForDisplay(answer.text)
    : message.text;
}

export function userInputAnswerMessageContext(
  message: {
    readonly messageId: string;
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
  },
  question:
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>,
        "questions" | "questionAnswer"
      >
    | undefined,
): OrchestrationMessageContext | undefined {
  const answer = question?.questionAnswer;
  if (
    message.context?.userInputAnswer ||
    !answer ||
    !question ||
    message.messageId !== `async-answer:${answer.requestId}`
  )
    return message.context;
  const ids =
    question.questions.length > 0
      ? question.questions.map((q) => q.id)
      : Object.keys(answer.questionTextById ?? answer.answers);
  const provider: string[] = [];
  const display: string[] = [];
  for (const id of ids) {
    const value = answer.answers[id];
    const field = question.questions.find((q) => q.id === id);
    const prompt = field?.question ?? answer.questionTextById?.[id];
    const emptySelection =
      Array.isArray(value) &&
      value.length === 0 &&
      field?.multiSelect === true &&
      field.required !== true;
    const raw =
      typeof value === "string"
        ? value.trim()
        : Array.isArray(value) && value.every((v) => typeof v === "string")
          ? value.join(", ").trim()
          : "";
    if (!raw && !emptySelection && !answer.attachmentsByQuestionId[id]?.length) continue;
    if (prompt !== undefined)
      provider.push(
        raw || emptySelection ? `${prompt}\n${emptySelection ? "None selected" : raw}` : prompt,
      );
    const ownText = emptySelection ? "None selected" : getQuestionAnswerText(value, field).trim();
    if (ownText) display.push(ownText);
  }
  // An edited queue entry keeps its id, but its text no longer represents the recorded answer.
  if (provider.length === 0 || provider.join("\n\n") !== message.text) return message.context;
  return {
    ...(message.context ?? { version: 1, records: [] }),
    userInputAnswer: { requestId: answer.requestId, text: display.join("\n\n") },
  };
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
