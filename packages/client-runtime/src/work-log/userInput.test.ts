import { describe, expect, it } from "vite-plus/test";

import {
  getQuestionAnswerPreview,
  getQuestionAnswerText,
  getQuestionTextPreview,
} from "./userInput.js";

// agy's ask_question submits 1-based option values that differ from the labels shown.
const numberedQuestion = {
  id: "q1",
  header: "Question 1",
  question: "What should happen next?",
  options: [
    { label: "Add focused tests", description: "Add focused tests", value: "1" },
    { label: "Refactor the module", description: "Refactor the module", value: "2" },
  ],
};

describe("answers to questions whose option values differ from their labels", () => {
  it("shows the picked option labels, not the submitted values", () => {
    expect(getQuestionAnswerText("1", numberedQuestion)).toBe("Add focused tests");
    expect(getQuestionAnswerText(["1", "2"], numberedQuestion)).toBe(
      "Add focused tests, Refactor the module",
    );
    expect(
      getQuestionAnswerPreview(
        {
          requestId: "request-1",
          answers: { q1: "1" },
          attachmentsByQuestionId: {},
          questionTextById: { q1: "What should happen next?" },
        },
        [numberedQuestion],
      ),
    ).toBe("Add focused tests");
  });
});

describe("question text preview", () => {
  const fruitQuestion = [
    "Fruit prices this week:",
    "",
    "| Fruit | Price (per kg) |",
    "| --- | --- |",
    "| Apple | €2.49 |",
    "| Banana | €1.79 |",
    "",
    "Would you buy any of these at these prices?",
  ].join("\n");
  const tableOnlyQuestion = ["Fruit | Price \\| VAT", ":--- | ---:", "Apple | €2.49"].join("\n");
  const answer = (questionTextById: Record<string, string>) => ({
    requestId: "request-1",
    answers: {},
    attachmentsByQuestionId: {},
    questionTextById,
  });

  it("leaves GFM tables out of the one-line heading", () => {
    expect(getQuestionTextPreview(answer({ q1: fruitQuestion, q2: "Pick  a\nday" }))).toBe(
      "Fruit prices this week: Would you buy any of these at these prices? · Pick a day",
    );
  });

  it("names the header cells when the question is only a table", () => {
    expect(getQuestionTextPreview(answer({ q1: tableOnlyQuestion }))).toBe("Fruit, Price | VAT");
  });

  it("keeps pipes that do not form a table", () => {
    expect(getQuestionTextPreview(answer({ q1: "Use a | b\n---\nor c?" }))).toBe(
      "Use a | b --- or c?",
    );
  });

  it("keeps tables inside fenced code", () => {
    const fenced = ["```", "| a | b |", "| --- | --- |", "| 1 | 2 |", "```"].join("\n");
    expect(getQuestionTextPreview(answer({ q1: fenced }))).toBe(
      "``` | a | b | | --- | --- | | 1 | 2 | ```",
    );
  });

  it("does not close a fence on a marker indented four spaces", () => {
    const fenced = ["~~~", "    ~~~", "| a | b |", "| --- | --- |", "~~~"].join("\n");
    expect(getQuestionTextPreview(answer({ q1: fenced }))).toBe(
      "~~~ ~~~ | a | b | | --- | --- | ~~~",
    );
  });

  it("drops table body rows without pipes until a blank line or another block", () => {
    expect(
      getQuestionTextPreview(answer({ q1: "| Fruit |\n| --- |\nApple\nBanana\n\nPick one?" })),
    ).toBe("Pick one?");
    expect(getQuestionTextPreview(answer({ q1: "| Fruit |\n| --- |\nApple\nBanana" }))).toBe(
      "Fruit",
    );
    expect(
      getQuestionTextPreview(answer({ q1: "| Fruit |\n| --- |\nApple\n```\n| x |\n```" })),
    ).toBe("``` | x | ```");
    expect(
      getQuestionTextPreview(answer({ q1: "| Item |\n| --- |\nApple\n***\nWhich item?" })),
    ).toBe("*** Which item?");
  });

  it("keeps indented code rows out of table detection", () => {
    const indented = "Example:\n\n    | Fruit |\n    | --- |\n    | Apple |\n\nPick one?";
    expect(getQuestionTextPreview(answer({ q1: indented }))).toBe(
      "Example: | Fruit | | --- | | Apple | Pick one?",
    );
  });

  it("falls back to the cleaned question text when nothing was answered", () => {
    expect(getQuestionAnswerPreview(answer({ q1: fruitQuestion }))).toBe(
      "Fruit prices this week: Would you buy any of these at these prices?",
    );
  });
});
