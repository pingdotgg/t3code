import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BotThreads from "../../../bots/BotThreads.ts";
import * as DecisionEngine from "../../../bots/DecisionEngine.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const DECISION_ENGINE_DECIDE_TOOL = "decision_engine_decide";

/** TruSphere's own limits: 1–32 questions and a 64 KiB body. */
export const DECISION_MAX_QUESTIONS = 32;
const MAX_STATE_TEXT = 60_000;

const Key = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u)).annotate({
  description: "This question's key in `answers`: letters, digits, _ or -.",
});
const Prompt = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)).annotate({
  description: "The question, asked about `state`.",
});

const Question = Schema.Union([
  Schema.Struct({ key: Key, type: Schema.Literal("noul"), prompt: Prompt }).annotate({
    description: "Yes or no: answered with `noul`, the probability of yes from 0 to 1.",
  }),
  Schema.Struct({
    key: Key,
    type: Schema.Literal("choice"),
    prompt: Prompt,
    choices: Schema.Record(Key, Schema.String.check(Schema.isMaxLength(500))).annotate({
      description: "Each option's name and what it means; answered with one option's name.",
    }),
  }),
  Schema.Struct({
    key: Key,
    type: Schema.Literal("score"),
    prompt: Prompt,
    criteria: Schema.Array(Schema.String.check(Schema.isMaxLength(200)))
      .check(Schema.isMinLength(2), Schema.isMaxLength(10))
      .annotate({
        description:
          'The scale\'s anchors, lowest first, e.g. ["can wait", "today", "right now"]; the score runs from 0 to the last anchor\'s index.',
      }),
  }),
]);

const Confidence = Schema.optionalKey(Schema.Number);

const Answer = Schema.Union([
  Schema.Struct({ type: Schema.Literal("noul"), noul: Schema.Number, confidence: Confidence }),
  Schema.Struct({ type: Schema.Literal("choice"), choice: Schema.String, confidence: Confidence }),
  Schema.Struct({ type: Schema.Literal("score"), score: Schema.Number, confidence: Confidence }),
  Schema.Struct({ type: Schema.Literal("refusal") }),
]);

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  BotThreads.BotThreads,
  DecisionEngine.DecisionEngine,
];

const DecideTool = Tool.make(DECISION_ENGINE_DECIDE_TOOL, {
  description: `Ask TruSphere's decision engine, a fast small decision model, quick questions about a state and get calibrated answers: yes/no (\`noul\`, a probability), \`choice\` (one of named options) or \`score\` (on a scale). Use it for cheap triage judgments, not open-ended reasoning or facts. Up to ${DECISION_MAX_QUESTIONS} questions per call, answered together; state and questions must fit in 64 KiB. Signed as the user through The Hub's TruSphere sign-in; state leaves this machine for TruSphere and its model provider. Returns \`answers\` by key (a \`refusal\` means the model declined that question), \`requestMs\` (the round trip to TruSphere, model included; TruSphere does not report the model's own time) and \`totalMs\`. Errors start with a code: KEV_DISABLED, KEV_NOT_CONFIGURED, KEV_UNAVAILABLE, KEV_RATE_LIMITED, KEV_TIMEOUT, SIGNED_OUT, NO_BINDING, NO_TRUSPHERE, and others.`,
  parameters: Schema.Struct({
    state: Schema.Union([
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_STATE_TEXT)),
      Schema.Record(Schema.String, Schema.Unknown),
    ]).annotate({
      description: "What to judge: text, or an object (sent as its JSON text).",
    }),
    questions: Schema.Array(Question).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(DECISION_MAX_QUESTIONS),
    ),
  }),
  success: Schema.Struct({
    answers: Schema.Record(Schema.String, Answer),
    requestMs: Schema.Number,
    totalMs: Schema.Number,
    usage: Schema.optionalKey(
      Schema.Struct({
        inputTokens: Schema.optionalKey(Schema.Number),
        cost: Schema.optionalKey(Schema.Number),
      }),
    ),
    truncated: Schema.optionalKey(Schema.Boolean),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Ask the decision engine")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

export const DecisionEngineToolkit = Toolkit.make(DecideTool);
