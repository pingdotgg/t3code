import { describe, expect, it } from "vite-plus/test";

import { getQuestionAnswerHistory, getQuestionAnswerText } from "./userInput.js";

// Shape the web client submits for an answer holding a review-comment chip.
const answerWithReviewComment = [
  "See my note: [Review comment: notes.md L2; ref=review-comment_c1]",
  "",
  '<t3_context version="1">',
  '<context kind="review-comment" id="review-comment_c1">',
  "file: notes.md",
  "range: L2 (2-2)",
  "comment:",
  "  Rename this",
  "diff:",
  "  +line changed",
  "</context>",
  "</t3_context>",
].join("\n");

describe("question answer display", () => {
  it("keeps the provider context envelope out of answer history and preview", () => {
    const history = getQuestionAnswerText(answerWithReviewComment);
    const preview = getQuestionAnswerHistory(
      {
        requestId: "request-1",
        answers: { q1: answerWithReviewComment },
        attachmentsByQuestionId: {},
        questionTextById: { q1: "What should change?" },
      },
      undefined,
    ).preview;

    expect(history).toBe("See my note: [Review comment: notes.md L2]");
    expect(preview).toContain("See my note:");
    expect(preview).not.toContain("<t3_context");

    const typedXml =
      'Use this XML literally: <t3_context version="1"><context kind="review-comment" id="example">keep me</context></t3_context>';
    expect(getQuestionAnswerText(typedXml)).toBe(typedXml);
  });

  it("shows picked option labels when submitted option values differ from labels", () => {
    const numberedQuestion = {
      id: "q1",
      header: "Question 1",
      question: "What should happen next?",
      options: [
        { label: "Add focused tests", description: "Add focused tests", value: "1" },
        { label: "Refactor the module", description: "Refactor the module", value: "2" },
      ],
    };
    expect(getQuestionAnswerText("1", numberedQuestion)).toBe("Add focused tests");
    expect(getQuestionAnswerText(["1", "2"], numberedQuestion)).toBe(
      "Add focused tests, Refactor the module",
    );
    expect(
      getQuestionAnswerHistory(
        {
          requestId: "request-2",
          answers: { q1: ["1", "2"] },
          attachmentsByQuestionId: {},
        },
        [numberedQuestion],
      ).preview,
    ).toBe("Add focused tests, Refactor the module");
  });
});
