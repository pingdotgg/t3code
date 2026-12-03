import { describe, expect, it } from "vite-plus/test";
import { userInputAnswerDisplayText, userInputAnswerMessageContext } from "./userInputAnswers.ts";

describe("async answer display", () => {
  const question = {
    questions: [
      { id: "10", header: "First", question: "First?", options: [] },
      { id: "2", header: "Sizes", question: "Sizes?", options: [], multiSelect: true },
      { id: "note", header: "Note", question: "Note?", options: [], required: false },
    ],
    questionAnswer: {
      requestId: "form",
      answers: { "2": [], "10": "line one\nline two", note: "", extra: "not submitted" },
      attachmentsByQuestionId: {},
    },
  };

  it("recovers only the matching ordered submission, including explicit empty selections", () => {
    const message = {
      messageId: "async-answer:form",
      text: "First?\nline one\nline two\n\nSizes?\nNone selected",
    };
    const context = userInputAnswerMessageContext(message, question);
    expect(context?.userInputAnswer?.text).toBe("line one\nline two\n\nNone selected");
    expect(
      userInputAnswerMessageContext({ ...message, text: "Edited answer" }, question),
    ).toBeUndefined();
    expect(userInputAnswerMessageContext(message, undefined)).toBeUndefined();
    expect(userInputAnswerDisplayText({ id: message.messageId, text: message.text, context })).toBe(
      "line one\nline two\n\nNone selected",
    );
  });

  it("uses self-contained display text without the earlier question and preserves edits", () => {
    const message = {
      messageId: "async-answer:form",
      text: "Changed",
      context: {
        version: 1 as const,
        records: [],
        userInputAnswer: { requestId: "form", text: "Changed" },
      },
    };
    expect(userInputAnswerMessageContext(message, question)).toBe(message.context);
    expect(userInputAnswerDisplayText({ ...message, id: message.messageId })).toBe("Changed");
  });

  it("leaves attachment-only reply text empty while preserving its original context records", () => {
    const input = {
      questions: [{ id: "file", header: "File", question: "Attach it?", options: [] }],
      questionAnswer: {
        requestId: "file",
        answers: { file: "" },
        attachmentsByQuestionId: {
          file: [
            {
              type: "file" as const,
              id: "attachment",
              name: "report.txt",
              mimeType: "text/plain",
              sizeBytes: 4,
            },
          ],
        },
      },
    };
    const context = userInputAnswerMessageContext(
      { messageId: "async-answer:file", text: "Attach it?" },
      input,
    );
    expect(context?.userInputAnswer?.text).toBe("");
  });
});
