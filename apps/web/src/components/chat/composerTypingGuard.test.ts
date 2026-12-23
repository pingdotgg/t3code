import { describe, expect, it } from "vite-plus/test";
import { createComposerTypingGuardState, updateComposerTypingGuard } from "./composerTypingGuard";

function typing() {
  return updateComposerTypingGuard(
    updateComposerTypingGuard(createComposerTypingGuardState(), { type: "focus" }),
    { type: "type", now: 1000 },
  );
}

describe("composer typing guard", () => {
  it.each(["send", "blur"] as const)("keeps a focused draft through a pause until %s", (type) => {
    let state = updateComposerTypingGuard(typing(), {
      type: "requests",
      requestIds: ["question", "approval"],
      draftQuestionIds: ["question"],
      now: 1200,
    });
    expect([...state.held]).toEqual(["question", "approval"]);
    state = updateComposerTypingGuard(state, { type: "idle", draftQuestionIds: ["question"] });
    expect([...state.held]).toEqual(["question"]);
    state = updateComposerTypingGuard(state, { type });
    expect([...state.held]).toEqual([]);
    expect(state.lastTypedAt).toBe(-Infinity);
    expect(state.focused).toBe(type !== "blur");
  });

  it("keeps a focused draft through a pause until reveal", () => {
    let state = updateComposerTypingGuard(typing(), {
      type: "requests",
      requestIds: ["question", "approval"],
      draftQuestionIds: ["question"],
      now: 1200,
    });
    state = updateComposerTypingGuard(state, { type: "idle", draftQuestionIds: ["question"] });
    expect([...state.held]).toEqual(["question"]);
    state = updateComposerTypingGuard(state, { type: "reveal", requestIds: ["question"] });
    expect([...state.held]).toEqual([]);
  });

  it.each([
    { label: "nonempty draft", draftQuestionIds: ["question"] },
    { label: "empty draft", draftQuestionIds: [] },
  ])(
    "releases only question ids on reveal before idle ($label) and preserves lastTypedAt",
    ({ draftQuestionIds }) => {
      let state = updateComposerTypingGuard(typing(), {
        type: "requests",
        requestIds: ["question", "approval"],
        draftQuestionIds,
        now: 1200,
      });
      expect([...state.held]).toEqual(["question", "approval"]);
      state = updateComposerTypingGuard(state, { type: "reveal", requestIds: ["question"] });
      expect([...state.held]).toEqual(["approval"]);
      expect(state.lastTypedAt).toBe(1000);
      state = updateComposerTypingGuard(state, {
        type: "requests",
        requestIds: ["question", "approval", "later-approval"],
        draftQuestionIds,
        now: 1350,
      });
      expect([...state.held]).toEqual(["approval", "later-approval"]);
      state = updateComposerTypingGuard(state, { type: "idle", draftQuestionIds });
      expect([...state.held]).toEqual([]);
    },
  );

  it("protects a question arriving after a pause until the draft is cleared", () => {
    const state = updateComposerTypingGuard(typing(), {
      type: "requests",
      requestIds: ["question", "approval"],
      draftQuestionIds: ["question"],
      now: 6000,
    });
    expect([...state.held]).toEqual(["question"]);
    expect(updateComposerTypingGuard(state, { type: "idle" }).held.size).toBe(0);
  });

  it.each(["idle"] as const)("releases on %s and never re-holds the request", (type) => {
    let state = updateComposerTypingGuard(typing(), {
      type: "requests",
      requestIds: ["question"],
      now: 1200,
    });
    state = updateComposerTypingGuard(state, { type });
    expect([...state.held]).toEqual([]);
    const released = state.held;
    state = updateComposerTypingGuard(state, { type });
    expect(state.held).toBe(released);
    state = updateComposerTypingGuard(state, { type: "focus" });
    state = updateComposerTypingGuard(state, { type: "type", now: 2000 });
    state = updateComposerTypingGuard(state, { type: "requests", requestIds: [], now: 2100 });
    state = updateComposerTypingGuard(state, {
      type: "requests",
      requestIds: ["question", "new-question"],
      now: 2200,
    });
    expect([...state.held]).toEqual(["new-question"]);
  });
});
