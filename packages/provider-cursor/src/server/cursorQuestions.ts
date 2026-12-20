import {
  TrimmedNonEmptyString,
  type OrchestrationV2UserInputQuestion,
  type ProviderUserInputAnswers,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// The SDK patch forwards the native AskQuestionInteractionQuery on this send only.
// Keep protobuf instances inside the worker. Only plain question data crosses stdio.
const decodeQuery = Schema.decodeUnknownOption(
  Schema.Struct({
    toolCallId: Schema.String,
    args: Schema.Struct({
      title: Schema.String,
      questions: Schema.NonEmptyArray(
        Schema.Struct({
          id: TrimmedNonEmptyString,
          prompt: Schema.String,
          promptMarkdown: Schema.optional(Schema.String),
          allowMultiple: Schema.Boolean,
          options: Schema.Array(
            Schema.Struct({ id: TrimmedNonEmptyString, label: TrimmedNonEmptyString }),
          ),
        }),
      ),
    }),
  }),
);

export interface CursorQuestion {
  readonly id: string;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}

interface CursorAnswer {
  readonly questionId: string;
  readonly selectedOptionIds: ReadonlyArray<string>;
  readonly freeformText: string;
}

// JSON form of AskQuestionResult. The SDK serializes the result using its own protobuf classes.
export type CursorQuestionResult =
  | { readonly success: { readonly answers: ReadonlyArray<CursorAnswer> } }
  | { readonly rejected: { readonly reason: string } };

export function cursorQuestionResult(
  questions: CursorQuestion["questions"],
  answers: ProviderUserInputAnswers | undefined,
): CursorQuestionResult | undefined {
  const result: Array<CursorAnswer> = [];
  for (const question of questions) {
    const raw = answers?.[question.id];
    const values: ReadonlyArray<unknown> = Array.isArray(raw) ? raw : [raw];
    if (values.length === 0 || (!question.multiSelect && values.length !== 1)) return undefined;
    const selected = new Set<string>();
    let freeformText = "";
    for (const value of values) {
      if (typeof value !== "string" || !value.trim()) return undefined;
      const option =
        question.options.find((entry) => entry.value === value) ??
        question.options.find((entry) => entry.label === value);
      if (option?.value !== undefined) selected.add(option.value);
      else if (values.length === 1) freeformText = value;
      else return undefined;
    }
    result.push({ questionId: question.id, selectedOptionIds: [...selected], freeformText });
  }
  return { success: { answers: result } };
}

export function makeCursorQuestions(notify: (request: CursorQuestion) => Promise<void>) {
  const pending = new Map<string, PromiseWithResolvers<CursorQuestionResult>>();
  let closed = false;
  const cancelled = { rejected: { reason: "The turn ended without a user answer." } };
  const answer = (id: string, result: CursorQuestionResult) => {
    const request = pending.get(id);
    if (request === undefined) return false;
    pending.delete(id);
    request.resolve(result);
    return true;
  };
  const onAskQuestion = async (queryId: number, input: unknown): Promise<CursorQuestionResult> => {
    if (closed) return cancelled;
    const decoded = decodeQuery(input);
    const invalid = { rejected: { reason: "Invalid AskQuestion request." } };
    if (Option.isNone(decoded)) return invalid;
    const { toolCallId, args } = decoded.value;
    const id = toolCallId.trim() || `query-${queryId}`;
    const existing = pending.get(id);
    if (existing !== undefined) return existing.promise;
    const questions: Array<OrchestrationV2UserInputQuestion> = [];
    for (const item of args.questions) {
      const question = item.promptMarkdown?.trim() || item.prompt.trim();
      if (
        !question ||
        questions.some((entry) => entry.id === item.id) ||
        new Set(item.options.map((option) => option.id)).size !== item.options.length
      )
        return invalid;
      questions.push({
        id: item.id,
        header: args.title.trim() || "Question",
        question,
        options: item.options.map(({ id, label }) => ({ value: id, label, description: label })),
        multiSelect: item.allowMultiple,
        allowCustomAnswer: true,
        required: true,
      });
    }
    const waiter = Promise.withResolvers<CursorQuestionResult>();
    pending.set(id, waiter);
    try {
      await notify({ id, questions });
    } catch {
      answer(id, { rejected: { reason: "T3 could not deliver the question." } });
    }
    return waiter.promise;
  };
  return {
    onAskQuestion,
    answer,
    close() {
      closed = true;
      for (const id of pending.keys()) answer(id, cancelled);
    },
  };
}
