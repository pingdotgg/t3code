import { describe, expect, it } from "vite-plus/test";

import {
  getQuestionAnswerPreview,
  getQuestionAnswerText,
  getQuestionOptions,
} from "./userInput.js";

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
    const preview = getQuestionAnswerPreview({
      requestId: "request-1",
      answers: { q1: answerWithReviewComment },
      attachmentsByQuestionId: {},
      questionTextById: { q1: "What should change?" },
    });

    expect(history).toBe("See my note: [Review comment: notes.md L2]");
    expect(preview).toContain("See my note:");
    expect(preview).not.toContain("<t3_context");

    const typedXml =
      'Use this XML literally: <t3_context version="1"><context kind="review-comment" id="example">keep me</context></t3_context>';
    expect(getQuestionAnswerText(typedXml)).toBe(typedXml);
  });

  describe("option values", () => {
    // Antigravity's ask_question answers with 1-based option indices.
    const questions = [
      {
        id: "q1",
        options: [
          { label: "Use Postgres", value: "1" },
          { label: "Use SQLite", value: "2" },
        ],
      },
      { id: "q2", options: [{ label: "Ship it" }, { label: "Wait" }] },
    ];

    it("shows option labels and keeps custom answers", () => {
      expect(
        getQuestionAnswerText(["2", "Something else"], getQuestionOptions(questions, "q1")),
      ).toBe("Use SQLite, Something else");
    });

    it("resolves each answer against its own question in the preview", () => {
      const preview = getQuestionAnswerPreview(
        {
          requestId: "request-1",
          answers: { q1: ["1", "2"], q2: "Ship it", q3: "1" },
          attachmentsByQuestionId: {},
        },
        questions,
      );
      expect(preview).toBe("Use Postgres, Use SQLite · Ship it · 1");
    });
  });
});
