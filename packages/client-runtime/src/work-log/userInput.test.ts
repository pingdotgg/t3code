import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import { getQuestionAnswerPreview, getQuestionAnswerText } from "./userInput.js";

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

describe("answers that quote an assistant response", () => {
  const citation: AssistantCitation = {
    version: 1,
    environmentId: EnvironmentId.make("environment-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("message-1"),
    text: "Use the cache",
    start: 0,
    end: 13,
    prefix: "",
    suffix: "",
    comment: "Why here?",
  };
  const answer = `Yes. ${serializeAssistantCitation(citation)}`;

  it("shows the quote and comment instead of the citation link", () => {
    expect(getQuestionAnswerText(answer)).toBe("Yes. Use the cache\nComment: Why here?");
  });

  it("keeps the citation when the caller renders it", () => {
    expect(getQuestionAnswerText(answer, undefined, { preserveCitations: true })).toBe(answer);
  });
});
