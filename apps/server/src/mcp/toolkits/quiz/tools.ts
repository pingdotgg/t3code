import { OrchestratorMcpFailure } from "@t3tools/contracts";
import {
  T3_LEARN_QUESTION_RULES,
  T3_LEARN_QUIZ_RULES_FULL,
} from "@t3tools/provider-core/server/learnInstructions";
import { QUESTION_CARD_TOOL_NAME, QUIZ_CARD_TOOL_NAME } from "@t3tools/shared/quizCard";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const verdict = Schema.optional(
  Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(600)).annotate({
    description:
      "Your verdict on the card the learner just answered (right or wrong, and why, in a line or two), shown first above this card. Required when their last message answered a card and you have not already given the verdict as visible text this turn; leave it out otherwise. It does not count as this card's teaching.",
  }),
);
const reply = Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(2000)).annotate({
  description:
    "Your words to the learner, shown as your message text just above the card; they never see your thinking. A number card's reply AND your visible text, even feedback on the last answer, must never restate formulas or solving steps already taught. Confirm the result and explain why in words, without replaying the method. For a wrong answer, name the slip (such as adding instead of multiplying) without repeating the rule or formula. If the idea was already taught visibly in this lesson, give only the new case's facts in reply. Otherwise the reply must teach the idea this card tests, why it holds and the facts it needs, without working this case. The card must need a step your teaching doesn't do. A short reply is refused unless purpose is set. When a picture is owed, give the verdict in visible text first; keep this card's reply for its new teaching. Point back (\"defined above\", \"recall\") only to words already in your visible messages; anything only in your thinking or tool output is new to the learner, so write it out and define its terms here. When purpose is set, the reply may be one short framing sentence.",
});
const source = Schema.String.pipe(Schema.check(Schema.isMaxLength(500))).annotate({
  description:
    "Shown to the learner under your reply. Where the project facts in reply come from: the file you read that runs them (e.g. `grader/bank/compose.py`). If a doc, README or CLAUDE.md says something different, name that doc and say it is out of date, e.g. `grader/bank/compose.py; docs/grading.md is out of date: it names grader/core.py, which nothing calls`. Empty string when the card is not about project files.",
});
const terms = Schema.Array(
  Schema.Struct({
    term: Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(60)),
    meaning: Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(200)),
  }),
)
  .check(Schema.isMaxLength(10))
  .annotate({
    description:
      "Each word in this card's reply or question, or in your text above it, that someone new to this field wouldn't know (technical terms, everyday words used in a special sense, abbreviations, project, file and column names), with its meaning as a short phrase in plain words that uses no other new word. Leave out words the learner used, words already defined in this lesson, and any word this card asks them to recall. The app adds the meaning where you used a word without defining it. [] if none.",
  });
const purpose = Schema.Literals(["opening-check", "explain-back"]).annotate({
  description:
    "Set only for the lesson's opening check of what the learner knows, or when asking them to explain a topic back before it is saved to their map; then the reply may be one framing sentence.",
});

export const QuizCardInput = Schema.Struct({
  verdict,
  terms,
  reply,
  source,
  purpose: Schema.optional(purpose),
  answer: Schema.String.pipe(Schema.check(Schema.isMaxLength(300))),
  explanation: Schema.String.pipe(Schema.check(Schema.isMaxLength(1500))),
  level: Schema.Literals(["remember", "understand", "apply", "analyse"]),
  question: Schema.String.pipe(Schema.check(Schema.isMaxLength(2000))),
  wrongOptions: Schema.Array(
    Schema.Struct({
      option: Schema.String.pipe(Schema.check(Schema.isMaxLength(300))),
      wrongIdea: Schema.String.pipe(Schema.check(Schema.isMaxLength(500))),
    }),
  ),
});

const QuizCardTool = Tool.make(QUIZ_CARD_TOOL_NAME, {
  description: T3_LEARN_QUIZ_RULES_FULL,
  parameters: QuizCardInput,
  // The returned reply has the source folded in, so it may exceed the input cap.
  success: Schema.Struct({
    quizCard: Schema.Struct({
      ...QuizCardInput.fields,
      terms: Schema.optional(terms),
      reply: Schema.String,
      source: Schema.optional(Schema.String),
      picturesChecked: Schema.optional(Schema.Literal(true)),
    }),
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Ask a quiz")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const QuestionCardInput = Schema.Struct({
  verdict,
  terms,
  reply,
  source,
  purpose: Schema.optional(purpose),
  question: Schema.String.pipe(Schema.check(Schema.isMaxLength(2000))),
  blanks: Schema.optional(
    Schema.Array(
      Schema.Struct({
        answers: Schema.Array(Schema.String.pipe(Schema.check(Schema.isMaxLength(100)))).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(4),
        ),
      }),
    )
      .check(Schema.isMinLength(1), Schema.isMaxLength(6))
      .annotate({
        description:
          "Set when the answer is a specific word, term, symbol or formula piece: one entry per ___ in the question, with every accepted form. The app gives one input per blank and marks each.",
      }),
  ),
  number: Schema.optional(
    Schema.Struct({
      answer: Schema.Number.pipe(Schema.check(Schema.isFinite())),
      tolerance: Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
      unit: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(40)))),
    }).annotate({
      description:
        "Set whenever the answer is a number (a calculation, count or measured value): the app gives a number input with the unit beside it and marks it right within tolerance, an absolute amount in the answer's unit; when the key uses rounded values (sin 37° ≈ 0.6), make tolerance cover answers worked with exact ones.",
    }),
  ),
});

const QuestionCardTool = Tool.make(QUESTION_CARD_TOOL_NAME, {
  description: T3_LEARN_QUESTION_RULES,
  parameters: QuestionCardInput,
  success: Schema.Struct({
    questionCard: Schema.Struct({
      ...QuestionCardInput.fields,
      terms: Schema.optional(terms),
      reply: Schema.String,
      source: Schema.optional(Schema.String),
      picturesChecked: Schema.optional(Schema.Literal(true)),
    }),
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Ask a question")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const QuizToolkit = Toolkit.make(QuizCardTool, QuestionCardTool);
