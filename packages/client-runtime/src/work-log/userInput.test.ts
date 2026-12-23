import { describe, expect, it } from "vite-plus/test";

import { getQuestionAnswerText } from "@t3tools/shared/questionAnswers";

import { pastedSecretReference } from "../secretRequest.ts";
import { getQuestionAnswerHistory } from "./userInput.js";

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
      getQuestionAnswerHistory(
        {
          requestId: "request-1",
          answers: { q1: "1" },
          attachmentsByQuestionId: {},
          questionTextById: { q1: "What should happen next?" },
        },
        [numberedQuestion],
      ).preview,
    ).toBe("Add focused tests");
  });
});

describe("answers with attached files", () => {
  const img = {
    type: "image" as const,
    id: "a",
    name: "screen.png",
    mimeType: "image/png",
    sizeBytes: 1,
  };
  const doc = {
    type: "file" as const,
    id: "b",
    name: 'spec "1".pdf',
    mimeType: "application/pdf",
    sizeBytes: 1,
  };
  const imgLine = 'Attached image "screen.png": "/srv/a.png"';
  const docLine =
    'Attached file "spec \\"1\\".pdf": "/srv/b.pdf" (text extracted to: "/srv/b.pdf.txt")';
  const text = (answer: unknown, attachments: ReadonlyArray<typeof img | typeof doc>) =>
    getQuestionAnswerHistory(
      { requestId: "r", answers: { q1: answer }, attachmentsByQuestionId: { q1: attachments } },
      [numberedQuestion],
    ).entries[0]?.text;

  it("hides the file paths the server appended for the provider", () => {
    expect(text(`My note\n\n${imgLine}\n${docLine}`, [img, doc])).toBe("My note");
    expect(text(["1", `${imgLine}\n${docLine}`], [img, doc])).toBe("Add focused tests");
    expect(text(imgLine, [img])).toBe("");
  });

  it("keeps text the user typed that only looks like a path line", () => {
    expect(text(imgLine, [])).toBe(imgLine);
    // Answers by message carry no appended paths, so a typed line naming the attachment stays.
    const typed = 'Attached image "screen.png": "/tmp/original.png"';
    expect(text(typed, [img])).toBe(typed);
    expect(text(`My note\n${imgLine}`, [img])).toBe(`My note\n${imgLine}`);
  });
});

describe("answers holding a saved key", () => {
  const reference = pastedSecretReference("STAGING_KEY", `/srv/secrets/files/${"0".repeat(32)}`);
  const history = (answers: Record<string, unknown>) =>
    getQuestionAnswerHistory({ requestId: "r", answers, attachmentsByQuestionId: {} }, undefined);

  it("names the key and keeps its reference for a client that draws it", () => {
    const key = { name: "STAGING_KEY", reference };
    expect(history({ a: "plain\nanswer", b: `Use \n ${reference}\n` })).toEqual({
      entries: [
        { id: "a", question: undefined, text: "plain\nanswer", parts: null, attachments: [] },
        {
          id: "b",
          question: undefined,
          text: "Use \n STAGING_KEY\n",
          parts: ["Use \n ", key, "\n"],
          attachments: [],
        },
      ],
      preview: "plain answer · Use STAGING_KEY",
      previewParts: ["plain answer · Use ", key],
    });
  });

  it("leaves an answer without one as it was", () => {
    expect(history({ a: "read it inside commands" })).toMatchObject({
      entries: [{ text: "read it inside commands", parts: null }],
      previewParts: null,
    });
  });
});
