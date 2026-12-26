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
  it("shows the key's name, not its file path and the agent's instruction", () => {
    const key = pastedSecretReference("STAGING_KEY", `/state/secrets/files/${"a".repeat(32)}`);
    const history = getQuestionAnswerHistory(
      {
        requestId: "r",
        answers: { q1: `Use ${key} here`, q2: ["1", key] },
        attachmentsByQuestionId: {},
      },
      [numberedQuestion, { ...numberedQuestion, id: "q2" }],
    );
    expect(history.entries.map((entry) => entry.text)).toEqual([
      "Use STAGING_KEY here",
      "Add focused tests, STAGING_KEY",
    ]);
    expect(history.preview).toBe("Use STAGING_KEY here · Add focused tests, STAGING_KEY");
    const secret = { secret: "STAGING_KEY" };
    expect(history.entries.map((entry) => entry.parts)).toEqual([
      ["Use ", secret, " here"],
      ["Add focused tests, ", secret],
    ]);
    expect(history.previewParts).toEqual(["Use ", secret, " here · Add focused tests, ", secret]);

    // A reference the opened answer leaves as typed must not become a key in the folded one.
    const retyped = getQuestionAnswerHistory(
      {
        requestId: "r",
        answers: { q1: ` ${key}\n\nnot ${key.replace(" (", "\n(")}` },
        attachmentsByQuestionId: {},
      },
      [numberedQuestion],
    );
    expect(retyped.previewParts).toEqual([secret, ` not ${key}`]);
    expect(retyped.preview).toBe(`STAGING_KEY not ${key}`);
  });
});
