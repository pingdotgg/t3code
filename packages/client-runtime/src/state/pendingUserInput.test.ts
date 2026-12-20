import { describe, expect, it } from "vite-plus/test";

import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "./pendingUserInput.ts";
import { seedUserInputDraftAnswers } from "./threadRequests.ts";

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
  it("prefers a custom answer over selected options", () => {
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        selectedOptionValues: ["Orchestration-first"],
        customAnswer: "Keep the existing envelope for one release",
      }),
    ).toBe("Keep the existing envelope for one release");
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

describe("setPendingUserInputCustomAnswer", () => {
  it("rejects arbitrary text when the provider only accepts offered options", () => {
    expect(setPendingUserInputCustomAnswer(nativeChoiceQuestion, undefined, "Other")).toEqual({});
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
});

describe("preselected answers", () => {
  const option = (label: string) => ({ label, description: label });

  it("toggles a checkbox from the preselected options, not from an empty selection", () => {
    const question = {
      id: "tags",
      options: [option("a"), option("b"), option("c")],
      multiSelect: true,
      initialSelections: ["a", "c"],
    };
    const seeded = () => seedUserInputDraftAnswers([question], {})[question.id];
    expect(togglePendingUserInputOptionSelection(question, seeded(), "a")).toEqual({
      customAnswer: "",
      selectedOptionValues: ["c"],
    });
    expect(togglePendingUserInputOptionSelection(question, seeded(), "b")).toEqual({
      customAnswer: "",
      selectedOptionValues: ["a", "c", "b"],
    });
  });

  it("lets an optional preselected choice be cleared and skipped", () => {
    const question = {
      id: "store",
      options: [option("sqlite"), option("redis")],
      allowCustomAnswer: false,
      required: false,
      initialSelections: ["sqlite"],
    };
    const seeded = seedUserInputDraftAnswers([question], {});
    expect(buildPendingUserInputAnswers([question], seeded)).toEqual({ store: "sqlite" });

    const cleared = togglePendingUserInputOptionSelection(question, seeded.store, "sqlite");
    expect(cleared).toEqual({ customAnswer: "" });
    expect(
      buildPendingUserInputAnswers(
        [question],
        seedUserInputDraftAnswers([question], { store: cleared }),
      ),
    ).toEqual({});
  });

  it("keeps a required choice selected when its option is clicked again", () => {
    const question = { id: "store", options: [option("sqlite")], allowCustomAnswer: false };
    const draft = { selectedOptionValues: ["sqlite"] };
    expect(togglePendingUserInputOptionSelection(question, draft, "sqlite")).toEqual({
      customAnswer: "",
      selectedOptionValues: ["sqlite"],
    });
  });
});

describe("prefilled answers", () => {
  const prefilled = { id: "n", options: [], initialAnswer: "4" };

  it("keeps a required prefilled field unanswered once its value is erased", () => {
    const required = { ...prefilled, required: true };
    expect(buildPendingUserInputAnswers([required], { n: { customAnswer: "" } })).toBeNull();
    expect(buildPendingUserInputAnswers([required], { n: { customAnswer: "4" } })).toEqual({
      n: "4",
    });
  });

  it("still sends an erased prefilled answer as written when the field is not required", () => {
    expect(buildPendingUserInputAnswers([prefilled], { n: { customAnswer: "" } })).toEqual({
      n: "",
    });
  });
});
