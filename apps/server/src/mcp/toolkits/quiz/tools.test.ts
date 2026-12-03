import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { QuestionCardInput, QuizCardInput, QuizToolkit } from "./tools.ts";

const decodeQuizCard = Schema.decodeUnknownSync(QuizCardInput);
const decodeQuestionCard = Schema.decodeUnknownSync(QuestionCardInput);

describe("QuestionCardInput", () => {
  it("accepts the bounded blanks and number a tutor sends", () => {
    const decode = Schema.decodeUnknownSync(QuestionCardInput);
    const blanks = {
      reply: "Check.",
      terms: [],
      source: "",
      question: "v = ___ + ___ t",
      blanks: [{ answers: ["v0", "v₀", "u", "v_0"] }, { answers: ["a"] }],
    };
    expect(decode(blanks)).toEqual(blanks);
    expect(
      decode({
        reply: "Check.",
        terms: [],
        source: "",
        purpose: "opening-check",
        question: "How fast?",
        number: { answer: 10, tolerance: 0.1 },
      }),
    ).toEqual({
      reply: "Check.",
      terms: [],
      source: "",
      purpose: "opening-check",
      question: "How fast?",
      number: { answer: 10, tolerance: 0.1 },
    });
    expect(() =>
      decode({
        terms: [],
        reply: "Check.",
        source: "",
        question: "x ___",
        blanks: [{ answers: [] }],
      }),
    ).toThrow();
    expect(() =>
      decode({
        reply: "Check.",
        terms: [],
        source: "",
        question: "x ___",
        blanks: [{ answers: ["a", "b", "c", "d", "e"] }],
      }),
    ).toThrow();
  });
});

describe("QuizCardInput", () => {
  it("requires a non-empty reply containing the card's teaching", () => {
    const card = {
      terms: [],
      answer: "A",
      source: "",
      explanation: "Because",
      level: "apply",
      question: "Which?",
      wrongOptions: [
        { option: "B", wrongIdea: "Mistake" },
        { option: "C", wrongIdea: "Another" },
      ],
    };
    expect(() => decodeQuizCard(card)).toThrow();
    expect(() => decodeQuizCard({ ...card, source: undefined, reply: "Teaching." })).toThrow();
    expect(() => decodeQuizCard({ ...card, reply: " " })).toThrow();
    expect(
      decodeQuizCard({ ...card, reply: "Dead checks score in the 0.01 to 0.25 band." }),
    ).toMatchObject({ reply: "Dead checks score in the 0.01 to 0.25 band." });
  });

  it("requires a reply on question cards too", () => {
    expect(() => decodeQuestionCard({ question: "Why?" })).toThrow();
    expect(
      decodeQuestionCard({ terms: [], reply: "Quick check first.", source: "", question: "Why?" }),
    ).toEqual({
      terms: [],
      reply: "Quick check first.",
      source: "",
      question: "Why?",
    });
  });
});

it("tells the model what a card's reply holds", () => {
  for (const tool of Object.values(QuizToolkit.tools)) {
    const schema = advertisedJsonSchema(tool) as { properties: Record<string, object> };
    expect(schema.properties.reply, tool.name).toMatchObject({
      maxLength: 2000,
      description: expect.stringContaining(
        "If the idea was already taught visibly in this lesson, give only the new case's facts in reply",
      ),
    });
    expect(schema.properties.source, tool.name).toMatchObject({
      maxLength: 500,
      description: expect.stringContaining("Shown to the learner under your reply"),
    });
    expect(schema.properties.purpose, tool.name).toMatchObject({
      description: expect.stringContaining("opening check"),
    });
  }
});
