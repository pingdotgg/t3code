import { describe, expect, it } from "vite-plus/test";

import {
  activeCustomQuestionAnswer,
  buildPendingUserInputAnswers,
  formatQueuedQuestionAnswers,
  unansweredQuestionTakeoverText,
  isPendingUserInputOptionSelected,
  questionHasSubmittableAnswer,
  questionSetUsesCustomAnswer,
  resolvePendingUserInputAnswer,
  selectPendingUserInputCustomAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "./pendingUserInput.ts";

const singleSelectQuestion = {
  id: "scope",
  header: "Scope",
  question: "What should the plan target first?",
  options: [
    { label: "Orchestration-first", description: "Focus on orchestration first" },
    { label: "Node.js", description: "Reuse TypeScript" },
  ],
  multiSelect: false,
} as const;

const nativeChoiceQuestion = {
  id: "result",
  header: "Result",
  question: "Which result should be used?",
  options: [
    { value: " first\t", label: "Result", description: "First result" },
    { value: "second", label: "Result", description: "Second result" },
  ],
  allowCustomAnswer: false,
  multiSelect: false,
} as const;

describe("resolvePendingUserInputAnswer", () => {
  it("preserves exact editor text, including a deliberately cleared answer", () => {
    const question = { ...singleSelectQuestion, initialAnswer: "  Proposed message\n" };
    expect(resolvePendingUserInputAnswer(question, { customAnswer: question.initialAnswer })).toBe(
      question.initialAnswer,
    );
    expect(resolvePendingUserInputAnswer(question, { customAnswer: "  Edited message\n\n" })).toBe(
      "  Edited message\n\n",
    );
    expect(resolvePendingUserInputAnswer(question, { customAnswer: "" })).toBe("");
    expect(resolvePendingUserInputAnswer(question, { customAnswer: " \n" })).toBe(" \n");
    expect(
      setPendingUserInputCustomAnswer(
        question,
        { selectedOptionValues: ["Orchestration-first"] },
        "",
      ),
    ).toEqual({ customAnswer: "" });
  });

  it("prefers a custom answer over selected options", () => {
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        selectedOptionValues: ["Orchestration-first"],
        customAnswer: "Keep the existing envelope for one release",
      }),
    ).toBe("Keep the existing envelope for one release");
  });

  it("does not replace a required choice with a custom answer", () => {
    expect(
      resolvePendingUserInputAnswer(nativeChoiceQuestion, {
        selectedOptionValues: ["second"],
        customAnswer: "Use another result",
      }),
    ).toBe("second");
  });

  it("does not submit labels or unknown values when an option has a value", () => {
    expect(
      resolvePendingUserInputAnswer(nativeChoiceQuestion, {
        selectedOptionValues: ["Result", "unknown"],
      }),
    ).toBeNull();
  });

  it("matches a label only for an option without a value", () => {
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, { selectedOptionValues: [" Node.js "] }),
    ).toBe("Node.js");
  });

  it("lets an optional text question stay blank", () => {
    const textQuestion = { id: "notes", options: [] };
    expect(resolvePendingUserInputAnswer({ ...textQuestion, required: false }, undefined)).toBe("");
    expect(
      resolvePendingUserInputAnswer({ ...textQuestion, required: false }, { customAnswer: " " }),
    ).toBe("");
    expect(resolvePendingUserInputAnswer(textQuestion, { customAnswer: " " })).toBeNull();
    expect(
      resolvePendingUserInputAnswer({ ...textQuestion, required: true }, { customAnswer: "" }),
    ).toBeNull();
  });

  it("accepts ready attachment-only answers while preserving selected options", () => {
    expect(resolvePendingUserInputAnswer(singleSelectQuestion, { attachmentCount: 1 })).toBe("");
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        attachmentCount: 1,
        selectedOptionValues: ["Node.js"],
      }),
    ).toBe("Node.js");
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        attachmentCount: 1,
        attachmentsBlocked: true,
      }),
    ).toBeNull();
    expect(
      resolvePendingUserInputAnswer(
        { ...singleSelectQuestion, allowCustomAnswer: false },
        { attachmentCount: 1 },
      ),
    ).toBeNull();
  });
});

describe("togglePendingUserInputOptionSelection", () => {
  it("selects and removes options with the same label independently", () => {
    const question = { ...nativeChoiceQuestion, multiSelect: true };
    const firstSelected = togglePendingUserInputOptionSelection(question, undefined, " first\t");
    const bothSelected = togglePendingUserInputOptionSelection(question, firstSelected, "second");

    expect(buildPendingUserInputAnswers([question], { result: bothSelected })).toEqual({
      result: [" first\t", "second"],
    });

    const secondSelected = togglePendingUserInputOptionSelection(
      question,
      bothSelected,
      " first\t",
    );
    expect(buildPendingUserInputAnswers([question], { result: secondSelected })).toEqual({
      result: ["second"],
    });
  });

  it("submits raw option values and leaves the draft alone for an unknown option", () => {
    const first = togglePendingUserInputOptionSelection(
      nativeChoiceQuestion,
      undefined,
      " first\t",
    );
    expect(isPendingUserInputOptionSelected(nativeChoiceQuestion, first, " first\t")).toBe(true);
    expect(isPendingUserInputOptionSelected(nativeChoiceQuestion, first, "second")).toBe(false);
    expect(buildPendingUserInputAnswers([nativeChoiceQuestion], { result: first })).toEqual({
      result: " first\t",
    });
    expect(togglePendingUserInputOptionSelection(nativeChoiceQuestion, first, "Result")).toBe(
      first,
    );
  });
});

describe("selectPendingUserInputCustomAnswer", () => {
  it("clears offered selections and restores retained custom text", () => {
    const selectedOption = {
      selectedOptionValues: ["Node.js"],
      customAnswer: "",
      retainedCustomAnswer: "Keep this custom reply",
    };
    expect(selectPendingUserInputCustomAnswer(singleSelectQuestion, selectedOption)).toEqual({
      customAnswer: "Keep this custom reply",
      retainedCustomAnswer: "Keep this custom reply",
    });
    expect(
      selectPendingUserInputCustomAnswer(singleSelectQuestion, {
        selectedOptionValues: ["Node.js"],
      }),
    ).toEqual({ customAnswer: "" });
    expect(
      selectPendingUserInputCustomAnswer(nativeChoiceQuestion, {
        selectedOptionValues: ["first"],
      }),
    ).toEqual({ selectedOptionValues: ["first"] });
  });
});

describe("setPendingUserInputCustomAnswer", () => {
  it("keeps Other text without treating it as a native choice-only answer", () => {
    expect(setPendingUserInputCustomAnswer(nativeChoiceQuestion, undefined, "Other")).toEqual({
      customAnswer: "Other",
      retainedCustomAnswer: "Other",
    });
    expect(
      buildPendingUserInputAnswers([nativeChoiceQuestion], { result: { customAnswer: "Other" } }),
    ).toBeNull();
    expect(
      buildPendingUserInputAnswers([nativeChoiceQuestion], {
        result: { selectedOptionValues: ["second"], customAnswer: "stale draft" },
      }),
    ).toEqual({ result: "second" });
  });
});

const compatQuestion = {
  id: "compat",
  header: "Compat",
  question: "How strict should compatibility be?",
  options: [{ label: "Keep current envelope", description: "Preserve current wire format" }],
  multiSelect: false,
} as const;

describe("unansweredQuestionTakeoverText", () => {
  it("carries the question and its options when a message takes over the turn", () => {
    expect(
      unansweredQuestionTakeoverText([
        {
          header: "Fuel",
          question: "What fuel sounds best?",
          options: [
            { label: "Coffee", description: "Hot and simple" },
            { label: "Tea", description: "Tea" },
          ],
        },
      ]),
    ).toBe(
      [
        "The assistant asked a question that was not answered. This message takes over that turn.",
        "",
        "Fuel",
        "What fuel sounds best?",
        "- Coffee: Hot and simple",
        "- Tea",
      ].join("\n"),
    );
    expect(unansweredQuestionTakeoverText([])).toBeNull();
  });
});

describe("formatQueuedQuestionAnswers", () => {
  it("puts a custom answer ahead of the native choice and keeps an offered option's label", () => {
    const drafts = {
      result: { customAnswer: "Use the archive" },
      scope: { selectedOptionValues: ["Node.js"] },
    };
    expect(
      buildPendingUserInputAnswers([nativeChoiceQuestion, singleSelectQuestion], drafts),
    ).toBeNull();
    expect(questionSetUsesCustomAnswer([nativeChoiceQuestion, singleSelectQuestion], drafts)).toBe(
      true,
    );
    expect(activeCustomQuestionAnswer(nativeChoiceQuestion, drafts.result)).toBe("Use the archive");
    expect(formatQueuedQuestionAnswers([nativeChoiceQuestion, singleSelectQuestion], drafts)).toBe(
      "Which result should be used?\nUse the archive\n\nWhat should the plan target first?\nNode.js",
    );
  });

  it("resolves native answers directly when questions accept custom answers", () => {
    const drafts = {
      scope: { selectedOptionValues: ["Node.js"] },
      compat: { customAnswer: "Commit them to release_1.0 first" },
    };
    expect(buildPendingUserInputAnswers([singleSelectQuestion, compatQuestion], drafts)).toEqual({
      scope: "Node.js",
      compat: "Commit them to release_1.0 first",
    });
  });

  it("keeps an offered empty-string option value instead of dropping it as blank", () => {
    const modeQuestion = {
      id: "mode",
      header: "Mode",
      question: "Which mode should run?",
      options: [
        { label: '""', value: "" },
        { label: "fast", value: "fast" },
      ],
      allowCustomAnswer: false,
      multiSelect: false,
    } as const;
    expect(
      formatQueuedQuestionAnswers([nativeChoiceQuestion, modeQuestion], {
        result: { customAnswer: "Use custom" },
        mode: { selectedOptionValues: [""] },
      }),
    ).toBe('Which result should be used?\nUse custom\n\nWhich mode should run?\n""');
  });

  it("preserves exact indentation and trailing newlines for questions with an initialAnswer", () => {
    const draftQuestion = {
      id: "body",
      header: "Body",
      question: "Edit the message",
      options: [],
      initialAnswer: "  Line 1\n",
    } as const;
    const drafts = {
      result: { customAnswer: "Use custom" },
      body: { customAnswer: "  Line 1\n  Line 2\n" },
    };
    expect(activeCustomQuestionAnswer(draftQuestion, drafts.body)).toBe("  Line 1\n  Line 2\n");
    expect(formatQueuedQuestionAnswers([nativeChoiceQuestion, draftQuestion], drafts)).toBe(
      "Which result should be used?\nUse custom\n\nEdit the message\n  Line 1\n  Line 2\n",
    );
  });

  it("disambiguates selected options whose labels collide by including their value", () => {
    expect(
      formatQueuedQuestionAnswers([nativeChoiceQuestion, singleSelectQuestion], {
        result: { selectedOptionValues: ["second"] },
        scope: { customAnswer: "Custom scope" },
      }),
    ).toBe(
      "Which result should be used?\nResult (second)\n\nWhat should the plan target first?\nCustom scope",
    );
  });

  it("does not silently drop custom Other text on an optional choice-only question", () => {
    const optionalChoiceQuestion = { ...nativeChoiceQuestion, required: false } as const;
    const drafts = { result: { customAnswer: "Use another archive" } };
    expect(buildPendingUserInputAnswers([optionalChoiceQuestion], drafts)).toBeNull();
    expect(questionSetUsesCustomAnswer([optionalChoiceQuestion], drafts)).toBe(true);
    expect(formatQueuedQuestionAnswers([optionalChoiceQuestion], drafts)).toBe(
      "Which result should be used?\nUse another archive",
    );
  });
});

describe("buildPendingUserInputAnswers", () => {
  it("returns a canonical answer map for complete prompts", () => {
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, compatQuestion], {
        scope: { selectedOptionValues: ["Orchestration-first"] },
        compat: { customAnswer: "Keep the current envelope for one release window" },
      }),
    ).toEqual({
      scope: "Orchestration-first",
      compat: "Keep the current envelope for one release window",
    });
  });

  it("answers a multi-select question with no options checked as an empty list", () => {
    const extrasQuestion = {
      id: "extras",
      header: "Extras",
      question: "Which extras do you want?",
      options: [{ label: "Lint" }, { label: "Tests" }, { label: "CI" }],
      multiSelect: true,
    } as const;
    const uncheckedAgain = togglePendingUserInputOptionSelection(
      extrasQuestion,
      togglePendingUserInputOptionSelection(extrasQuestion, undefined, "Lint"),
      "Lint",
    );
    const scope = { selectedOptionValues: ["Node.js"] };

    expect(buildPendingUserInputAnswers([singleSelectQuestion, extrasQuestion], { scope })).toEqual(
      { scope: "Node.js", extras: [] },
    );
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, extrasQuestion], {
        scope,
        extras: uncheckedAgain,
      }),
    ).toEqual({ scope: "Node.js", extras: [] });
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, extrasQuestion], { extras: {} }),
    ).toBeNull();
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, { ...extrasQuestion, required: true }], {
        scope,
      }),
    ).toBeNull();
  });

  it("waits for the provider's minimum number of checked options", () => {
    const targets = {
      id: "targets",
      header: "Targets",
      question: "Where should the tests run?",
      options: [{ label: "Web" }, { label: "Desktop" }, { label: "Mobile" }],
      multiSelect: true,
      minSelections: 2,
    } as const;
    const answers = (selectedOptionValues: ReadonlyArray<string>) =>
      buildPendingUserInputAnswers([targets], { targets: { selectedOptionValues } });

    expect(answers([])).toEqual({ targets: [] });
    expect(answers(["Web"])).toBeNull();
    expect(answers(["Web", "Mobile"])).toEqual({ targets: ["Web", "Mobile"] });

    const required = { ...targets, required: true };
    for (const draft of [
      { customAnswer: "CI" },
      { attachmentCount: 1 },
      { selectedOptionValues: ["Web"], attachmentCount: 1 },
    ]) {
      expect(buildPendingUserInputAnswers([required], { targets: draft })).toBeNull();
    }
    expect(
      buildPendingUserInputAnswers([required], {
        targets: { selectedOptionValues: ["Web", "Desktop"], attachmentCount: 1 },
      }),
    ).toEqual({ targets: ["Web", "Desktop"] });
    expect(activeCustomQuestionAnswer(required, { customAnswer: "CI" })).toBeNull();
    expect(questionHasSubmittableAnswer(required, { customAnswer: "CI" })).toBe(false);
    expect(formatQueuedQuestionAnswers([required], { targets: { customAnswer: "CI" } })).toBeNull();
  });

  it("omits an unselected optional single choice and keeps explicit false and empty choices", () => {
    const extras = {
      id: "extras",
      options: [
        { label: "true", value: "true" },
        { label: "false", value: "false" },
      ],
      allowCustomAnswer: false,
      required: false,
    };
    const mode = {
      id: "mode",
      options: [
        { label: '""', value: "" },
        { label: "fast", value: "fast" },
      ],
      allowCustomAnswer: false,
      required: false,
    };

    expect(buildPendingUserInputAnswers([extras, mode], {})).toEqual({});
    expect(
      buildPendingUserInputAnswers([extras, mode], {
        extras: { selectedOptionValues: ["false"] },
        mode: { selectedOptionValues: [""] },
      }),
    ).toEqual({ extras: "false", mode: "" });
    expect(
      buildPendingUserInputAnswers([extras, mode], { extras: { attachmentsBlocked: true } }),
    ).toBeNull();
    expect(buildPendingUserInputAnswers([{ ...extras, required: undefined }, mode], {})).toBeNull();
  });
});

it.each([
  ["single-select", singleSelectQuestion, ["Orchestration-first"], '"Orchestration-first"'],
  [
    "multi-select",
    {
      ...singleSelectQuestion,
      multiSelect: true,
      options: [{ label: "Server" }, { label: "Web" }],
    },
    ["Server", "Web"],
    '["Server","Web"]',
  ],
])("sends a %s answer to a question with the id __proto__", (_kind, question, selected, json) => {
  const answers = buildPendingUserInputAnswers(
    [
      { ...question, id: "__proto__" },
      { ...singleSelectQuestion, id: "name" },
    ],
    {
      ["__proto__"]: { selectedOptionValues: selected },
      name: { selectedOptionValues: ["Orchestration-first"] },
    },
  );

  expect(JSON.stringify(answers)).toBe(`{"__proto__":${json},"name":"Orchestration-first"}`);
});
