import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { formatInlineContextReference } from "./lib/composerContextReferences";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";

import {
  answerContextRecords,
  carryDisplacedCustomAnswerIntoPrompt,
  derivePendingUserInputProgress,
  projectPendingUserInputAnswer,
  withdrawDisplacedCustomAnswerFromPrompt,
} from "./pendingUserInput";

describe("projectPendingUserInputAnswer", () => {
  const record = threadContextRecord(
    {
      environmentId: EnvironmentId.make("env-answer"),
      threadId: ThreadId.make("reference-thread"),
    },
    "Reference work",
  );

  // regression: #28022, #36293 review comment and preview annotation chips in an answer reached the agent as bare links
  it("sends thread draft chips with their full content", () => {
    const reviewComment = {
      id: "file-comment-1",
      sectionId: "branch",
      sectionTitle: "Changes",
      filePath: "notes.md",
      startIndex: 2,
      endIndex: 2,
      rangeLabel: "+2",
      text: "Rename this to line two updated",
      diff: "@@ -0,0 +2,1 @@\n+line two changed",
      fenceLanguage: "diff",
    };
    const annotation = {
      id: "annotation-1",
      pageUrl: "http://localhost:3000/",
      pageTitle: "Home",
      comment: "FIRST NOTE: this features section looks too bare; add three feature cards",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const records = answerContextRecords(undefined, {
      reviewComments: [reviewComment],
      previewAnnotations: [annotation],
    });
    const answer = `See my notes: ${records
      .map((record) =>
        formatInlineContextReference({
          kind: record.kind,
          contextId: record.contextId,
          label: record.label,
        }),
      )
      .join(" ")}`;
    const projected = projectPendingUserInputAnswer(answer, records);
    expect(projected).toContain("Rename this to line two updated");
    expect(projected).toContain("+line two changed");
    expect(projected).toContain(`comment: ${annotation.comment}`);
  });

  // regression: #18789 answers to pending questions lost exact text and option values
  it("preserves option values and exact answer text", () => {
    const options = [" first\t", "second"];
    expect(projectPendingUserInputAnswer(options, [record])).toBe(options);
    expect(projectPendingUserInputAnswer("  Edited answer\n", [record])).toBe("  Edited answer\n");
  });
});

const singleSelectQuestion = {
  id: "scope",
  header: "Scope",
  question: "What should the plan target first?",
  options: [
    {
      label: "Orchestration-first",
      description: "Focus on orchestration first",
    },
  ],
  multiSelect: false,
} as const;

describe("pending user input question progress", () => {
  const questions = [
    singleSelectQuestion,
    {
      id: "compat",
      header: "Compat",
      question: "How strict should compatibility be?",
      options: [
        {
          label: "Keep current envelope",
          description: "Preserve current wire format",
        },
      ],
      multiSelect: false,
    },
  ] as const;

  it("derives the active question and advancement state", () => {
    expect(
      derivePendingUserInputProgress(
        questions,
        {
          scope: {
            selectedOptionValues: ["Orchestration-first"],
          },
        },
        0,
      ),
    ).toMatchObject({
      questionIndex: 0,
      activeQuestion: questions[0],
      selectedOptionValues: ["Orchestration-first"],
      customAnswer: "",
      resolvedAnswer: "Orchestration-first",
      answeredQuestionCount: 1,
      isLastQuestion: false,
      isComplete: false,
      canAdvance: true,
    });
  });

  it("advances past an unselected optional single choice", () => {
    const optionalChoice = {
      id: "extras",
      header: "Extras",
      question: "Include extras?",
      options: [
        { label: "true", description: "Yes", value: "true" },
        { label: "false", description: "No", value: "false" },
      ],
      allowCustomAnswer: false,
      required: false,
    } as const;
    const mixed = [optionalChoice, singleSelectQuestion] as const;

    expect(derivePendingUserInputProgress(mixed, {}, 0)).toMatchObject({
      canAdvance: true,
      isComplete: false,
    });
    expect(
      derivePendingUserInputProgress(mixed, { extras: { attachmentsBlocked: true } }, 0),
    ).toMatchObject({ canAdvance: false });
    expect(derivePendingUserInputProgress(mixed, {}, 1)).toMatchObject({ canAdvance: false });
    expect(
      derivePendingUserInputProgress(
        mixed,
        { scope: { selectedOptionValues: ["Orchestration-first"] } },
        1,
      ),
    ).toMatchObject({ canAdvance: true, isComplete: true });
  });
});

describe("carryDisplacedCustomAnswerIntoPrompt", () => {
  // regression: #12577 clicking a question option discarded typed text
  it("moves the typed answer into an empty thread draft", () => {
    expect(carryDisplacedCustomAnswerIntoPrompt("", "also rename the flag ")).toBe(
      "also rename the flag",
    );
  });

  it("appends the typed answer after an existing thread draft", () => {
    expect(carryDisplacedCustomAnswerIntoPrompt("first half\n", "second half")).toBe(
      "first half\n\nsecond half",
    );
  });
});

describe("withdrawDisplacedCustomAnswerFromPrompt", () => {
  // regression: #35205 an answer restored with undo stayed in the thread draft and was sent twice
  it("takes set-aside text back out of the thread draft and leaves the rest", () => {
    const setAside = carryDisplacedCustomAnswerIntoPrompt("", "first answer ");
    expect(withdrawDisplacedCustomAnswerFromPrompt(setAside, "first answer ")).toBe("");

    const afterDraft = carryDisplacedCustomAnswerIntoPrompt("draft", "first answer");
    expect(withdrawDisplacedCustomAnswerFromPrompt(afterDraft, "first answer")).toBe("draft");

    const beforeSecond = carryDisplacedCustomAnswerIntoPrompt(setAside, "second answer");
    expect(
      withdrawDisplacedCustomAnswerFromPrompt(beforeSecond, "first answer", ["second answer"]),
    ).toBe("second answer");

    const between = carryDisplacedCustomAnswerIntoPrompt(afterDraft, "second answer");
    expect(
      withdrawDisplacedCustomAnswerFromPrompt(between, "first answer", ["second answer"]),
    ).toBe("draft\n\nsecond answer");
  });

  it("withdraws an earlier displaced answer when later displaced answers carry inline file references", () => {
    const fileRef1 = formatInlineContextReference({
      kind: "file",
      contextId: "file_q1",
      label: "first.txt",
    });
    const fileRef2 = formatInlineContextReference({
      kind: "file",
      contextId: "file_q2",
      label: "second.txt",
    });

    // Q1 text only, Q2 text + file reference, empty base draft.
    const q1ThenQ2WithFile = `first answer ${fileRef2}\n\nsecond answer`;
    const afterUndoQ1 = withdrawDisplacedCustomAnswerFromPrompt(q1ThenQ2WithFile, "first answer", [
      { text: "second answer", fileReferences: [fileRef2] },
    ]);
    expect(afterUndoQ1).toBe(`${fileRef2}\n\nsecond answer`);
    expect(
      withdrawDisplacedCustomAnswerFromPrompt(afterUndoQ1, {
        text: "second answer",
        fileReferences: [fileRef2],
      }),
    ).toBe("");

    // Existing base draft + Q1 (file + text) + Q2 (file + text), undo Q1 then undo Q2.
    const withBase = `existing draft ${fileRef1}\n\nfirst answer ${fileRef2}\n\nsecond answer`;
    const afterUndoQ1WithBase = withdrawDisplacedCustomAnswerFromPrompt(
      withBase,
      { text: "first answer", fileReferences: [fileRef1] },
      [{ text: "second answer", fileReferences: [fileRef2] }],
    );
    expect(afterUndoQ1WithBase).toBe(`existing draft ${fileRef2}\n\nsecond answer`);
    expect(
      withdrawDisplacedCustomAnswerFromPrompt(afterUndoQ1WithBase, {
        text: "second answer",
        fileReferences: [fileRef2],
      }),
    ).toBe("existing draft");

    // File-only middle question between two text answers.
    const withFileOnlyMiddle = `first answer ${fileRef1}\n\nthird answer`;
    expect(
      withdrawDisplacedCustomAnswerFromPrompt(withFileOnlyMiddle, "first answer", [
        { text: "", fileReferences: [fileRef1] },
        { text: "third answer" },
      ]),
    ).toBe(`${fileRef1}\n\nthird answer`);
  });
});
