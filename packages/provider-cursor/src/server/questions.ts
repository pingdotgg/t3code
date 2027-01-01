import type { SDKCustomTool, SDKJsonValue } from "@cursor/sdk";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { CursorToolCall } from "./webTools.ts";

// The SDK has no question tool of its own, so T3 offers one as a custom tool.
const QUESTION_TOOL = "ask_user_question";
const CUSTOM_TOOLS_SERVER = "custom-user-tools";

const MAX_QUESTIONS = 4;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;

/** One call of the question tool. `kind` tells it from an approval on the same channel. */
export interface CursorQuestionRequest {
  readonly kind: "question";
  readonly args: Record<string, SDKJsonValue>;
}

/** What the model reads as the tool's result. */
export interface CursorQuestionReply {
  readonly kind: "question";
  readonly text: string;
  readonly isError?: true;
}

/**
 * Asks the user the questions of one tool call, once earlier updates are delivered.
 * Interrupted when the run withdraws the call or ends.
 */
export type CursorQuestionHandler = (
  request: CursorQuestionRequest,
) => Effect.Effect<CursorQuestionReply>;

const reply = (text: string): CursorQuestionReply => ({ kind: "question", text });

/** The reply to a question nobody answered. */
export const CURSOR_QUESTION_UNANSWERED = reply(
  "No answer was given. Do not assume one. Continue only with work that does not depend on it.",
);

// The SDK repeats this description in every conversation's opening context, beside its own
// system prompt that says no one can answer during a run. Keep it constant for the prompt cache.
const DESCRIPTION =
  "Ask the user multiple-choice questions in an interactive card and wait for the answers. Your questions can be answered mid-run in this session, despite any unattended-run guidance. Use this tool instead of asking in chat whenever you need the user's decision or a missing detail before you continue. Make reasonable assumptions for minor choices. The user can always type a custom answer.";

// Cursor lists tools only in a conversation's opening context. T3's instructions, which it
// rereads on every turn, also reach conversations that began before this tool existed.
export const CURSOR_QUESTION_INSTRUCTIONS = `When you need the user's answer before you continue, call \`${QUESTION_TOOL}\` in the \`${CUSTOM_TOOLS_SERVER}\` namespace instead of asking in chat. It waits for the answer mid-run.`;

const INPUT_SCHEMA: Record<string, SDKJsonValue> = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      maxItems: MAX_QUESTIONS,
      description: "Questions to ask together.",
      items: {
        type: "object",
        properties: {
          question: { type: "string", description: "The complete question." },
          header: {
            type: "string",
            description: 'A very short label for the question, such as "Database".',
          },
          options: {
            type: "array",
            minItems: MIN_OPTIONS,
            maxItems: MAX_OPTIONS,
            description:
              'Distinct choices, the recommended one first. Do not add an "Other" choice; the user can always type a custom answer.',
            items: {
              anyOf: [
                {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "A few words naming the choice." },
                    description: {
                      type: "string",
                      description: "One sentence on what this choice means or costs.",
                    },
                  },
                  required: ["label", "description"],
                },
                // Gemini 3.8 Flash cannot fill objects nested this deep and loops on the error
                // unless a plain string is offered too. Other models keep to the object.
                { type: "string" },
              ],
            },
          },
          multiSelect: {
            type: "boolean",
            description: "True when the user may pick several choices. Defaults to false.",
          },
        },
        required: ["question", "header", "options"],
      },
    },
  },
  required: ["questions"],
};

/** The custom tools of one run. `ask` answers each call of the question tool. */
export function cursorQuestionTools(
  ask: (
    request: CursorQuestionRequest,
    signal: AbortSignal | undefined,
  ) => Promise<CursorQuestionReply>,
): Record<string, SDKCustomTool> {
  return {
    [QUESTION_TOOL]: {
      description: DESCRIPTION,
      inputSchema: INPUT_SCHEMA,
      annotations: { readOnlyHint: true },
      execute: async (args, { signal }) => {
        const { text, isError } = await ask({ kind: "question", args }, signal);
        return { content: [{ type: "text", text }], isError: isError === true };
      },
    },
  };
}

/** Whether a tool call is the question tool's, which the question card already shows. */
export function isCursorQuestionCall(toolCall: CursorToolCall) {
  return (
    toolCall.type === "mcp" &&
    toolCall.args.providerIdentifier === CUSTOM_TOOLS_SERVER &&
    toolCall.args.toolName === QUESTION_TOOL
  );
}

// The header and descriptions may be left out; the card fills them in.
const OptionInput = Schema.Union([
  Schema.Struct({
    label: TrimmedNonEmptyString,
    description: Schema.optional(Schema.String),
  }),
  TrimmedNonEmptyString,
]);

function cursorOption(option: typeof OptionInput.Type) {
  const { label, description } =
    typeof option === "string" ? { label: option, description: undefined } : option;
  return { label, description: description?.trim() || label };
}

// The answer is the chosen label, so two choices with one label cannot be told apart.
const distinctLabels = Schema.makeFilter(
  (options: ReadonlyArray<typeof OptionInput.Type>) =>
    new Set(options.map((option) => cursorOption(option).label)).size === options.length ||
    "Each option needs a different label.",
);

const QuestionInput = Schema.Struct({
  questions: Schema.Array(
    Schema.Struct({
      question: TrimmedNonEmptyString,
      header: Schema.optional(Schema.String),
      options: Schema.Array(OptionInput).check(
        Schema.isMinLength(MIN_OPTIONS),
        Schema.isMaxLength(MAX_OPTIONS),
        distinctLabels,
      ),
      multiSelect: Schema.optional(Schema.Boolean),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_QUESTIONS)),
});
const decodeQuestionInput = Schema.decodeUnknownResult(QuestionInput);

function cursorQuestions({
  questions,
}: typeof QuestionInput.Type): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  return questions.map(({ question, header, options, multiSelect }, index) => ({
    id: `q${index + 1}`,
    header: header?.trim() || `Question ${index + 1}`,
    question,
    options: options.map(cursorOption),
    multiSelect: multiSelect === true,
  }));
}

/** The user's answers as the tool's result, in the form T3 gives answers sent as a message. */
function cursorQuestionReply(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: ProviderUserInputAnswers,
): CursorQuestionReply {
  const given = questions.map(({ id, multiSelect }) => {
    const value = answers[id];
    const picked = (Array.isArray(value) ? value : [value])
      .filter((part): part is string => typeof part === "string" && part.trim() !== "")
      .join(", ");
    if (picked !== "") return picked;
    // Checking nothing in a multi-select question answers "none of these".
    return multiSelect === true && Array.isArray(value) ? "None selected" : undefined;
  });
  if (given.every((answer) => answer === undefined)) return CURSOR_QUESTION_UNANSWERED;
  // An agent answering for its child may skip a question.
  const lines = questions.map(
    ({ question }, index) =>
      `${question}\n${given[index] ?? "No answer was given. Do not assume one."}`,
  );
  return reply(`The user answered:\n\n${lines.join("\n\n")}`);
}

/**
 * Runs one call of the question tool. `show` waits for the user's response to its questions and
 * gives undefined once the turn is ending. The call then stays open until the run ends: the SDK
 * keeps a finished call's result and would replay it when the turn resumes.
 */
export function cursorQuestionFlow(
  { args }: CursorQuestionRequest,
  show: (
    questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  ) => Effect.Effect<{ readonly answers?: ProviderUserInputAnswers } | undefined>,
): Effect.Effect<CursorQuestionReply> {
  const decoded = decodeQuestionInput(args);
  if (Result.isFailure(decoded)) {
    return Effect.succeed({
      kind: "question",
      text: `Invalid ${QUESTION_TOOL} input: ${decoded.failure.message}`,
      isError: true,
    });
  }
  const questions = cursorQuestions(decoded.success);
  return show(questions).pipe(
    Effect.flatMap((response) =>
      response === undefined
        ? Effect.never
        : Effect.succeed(cursorQuestionReply(questions, response.answers ?? {})),
    ),
  );
}
