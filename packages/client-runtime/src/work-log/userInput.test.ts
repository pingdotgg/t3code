import { describe, expect, it } from "vite-plus/test";

import { getQuestionAnswerText } from "@t3tools/shared/questionAnswers";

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

const img = {
  type: "image" as const,
  id: "thread-1-img-1",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 12,
};
const doc = {
  type: "file" as const,
  id: "thread-1-doc-1",
  name: 'spec "a+b" (1).pdf',
  mimeType: "application/pdf",
  sizeBytes: 24,
};
const imgLine = 'Attached image "screen.png": "/srv/attachments/thread-1-img-1.png"';
const docLine =
  'Attached file "spec \\"a+b\\" (1).pdf": "C:\\\\srv\\\\thread-1-doc-1.pdf" (text extracted to: "C:\\\\srv\\\\thread-1-doc-1.pdf.txt")';
const history = (
  answers: Record<string, unknown>,
  attachmentsByQuestionId: Record<string, ReadonlyArray<typeof img | typeof doc>>,
  question: NonNullable<Parameters<typeof getQuestionAnswerHistory>[1]>[number] = numberedQuestion,
) => getQuestionAnswerHistory({ requestId: "req", answers, attachmentsByQuestionId }, [question]);

describe("answers with attached files", () => {
  it("strips server-appended attachment path lines while preserving user text and attachments", () => {
    const multi = history({ q1: ["1", `${imgLine}\n${docLine}`] }, { q1: [img, doc] });
    expect(multi.preview).toBe("Add focused tests");
    expect(multi.entries[0]?.text).toBe("Add focused tests");
    expect(multi.entries[0]?.attachments).toEqual([img, doc]);

    const onlyImg = history({ q1: imgLine }, { q1: [img] });
    expect(onlyImg.entries[0]?.text).toBe("");
    expect(onlyImg.preview).toBe("screen.png");

    const optionalOnlyImg = history(
      { q1: [imgLine] },
      { q1: [img] },
      { ...numberedQuestion, multiSelect: true, required: false },
    );
    expect(optionalOnlyImg.entries[0]?.text).toBe("");
    expect(optionalOnlyImg.preview).toBe("screen.png");

    const fake = 'Attached image "fake.png": "/etc/passwd"';
    expect(history({ q1: `${fake}\n\nLine 2\n\n${imgLine}` }, { q1: [img] }).entries[0]?.text).toBe(
      `${fake}\n\nLine 2`,
    );
  });

  it("leaves attachment-like text untouched when not emitted by the server", () => {
    expect(history({ q1: imgLine }, {}).entries[0]?.text).toBe(imgLine);
    expect(history({ q1: `My note\n${imgLine}` }, { q1: [img] }).entries[0]?.text).toBe(
      `My note\n${imgLine}`,
    );
    expect(history({ q1: `My note\n\n${imgLine} extra` }, { q1: [img] }).entries[0]?.text).toBe(
      `My note\n\n${imgLine} extra`,
    );
  });
});
