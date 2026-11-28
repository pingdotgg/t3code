import { describe, expect, it } from "vite-plus/test";
import {
  COMPOSER_TYPING_IDLE_MS,
  createComposerTypingGuardState,
  updateComposerTypingGuard,
} from "./composerTypingGuard";

function typing() {
  return updateComposerTypingGuard(
    updateComposerTypingGuard(createComposerTypingGuardState(), { type: "focus" }),
    { type: "type", now: 1000 },
  );
}

describe("composer typing guard", () => {
  it.each(["idle", "send", "blur"] as const)(
    "releases on %s and never re-holds the request",
    (type) => {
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
    },
  );

  it.each([
    { focused: false, hasDraft: false, dictating: true },
    { focused: true, hasDraft: true, dictating: false },
  ])("holds while composing beyond the typing timeout: %j", (composition) => {
    let state = { ...typing(), ...composition };
    state = updateComposerTypingGuard(state, {
      type: "requests",
      requestIds: ["question", "approval"],
      now: 1000 + COMPOSER_TYPING_IDLE_MS + 1,
    });
    expect([...state.held]).toEqual(["question", "approval"]);
    state = updateComposerTypingGuard(state, { type: "idle" });
    expect([...state.held]).toEqual(["question", "approval"]);
    for (const type of ["send", "blur"] as const) {
      const released = updateComposerTypingGuard(state, { type });
      expect([...released.held]).toEqual([]);
    }
    state = updateComposerTypingGuard(state, {
      type: "composition",
      hasDraft: false,
      dictating: false,
    });
    expect([...state.held]).toEqual([]);
  });

  it("keeps a dictated draft held until it is cleared", () => {
    let state = updateComposerTypingGuard(typing(), {
      type: "composition",
      hasDraft: false,
      dictating: true,
    });
    state = updateComposerTypingGuard(state, {
      type: "requests",
      requestIds: ["question"],
      now: 4000,
    });
    state = updateComposerTypingGuard(state, {
      type: "composition",
      hasDraft: true,
      dictating: true,
    });
    state = updateComposerTypingGuard(state, {
      type: "composition",
      hasDraft: true,
      dictating: false,
    });
    state = updateComposerTypingGuard(state, { type: "idle" });
    expect([...state.held]).toEqual(["question"]);
    state = updateComposerTypingGuard(state, {
      type: "composition",
      hasDraft: false,
      dictating: false,
    });
    expect([...state.held]).toEqual([]);
  });

  it("only holds an empty focused draft within the idle window", () => {
    const state = updateComposerTypingGuard(typing(), {
      type: "requests",
      requestIds: ["question"],
      now: 1000 + COMPOSER_TYPING_IDLE_MS,
    });
    expect([...state.held]).toEqual([]);
  });

  it("does not hide a request that already took over when typing starts", () => {
    let state = updateComposerTypingGuard(createComposerTypingGuardState(), {
      type: "requests",
      requestIds: ["question"],
      now: 0,
    });
    const held = state.held;
    state = updateComposerTypingGuard(state, { type: "focus" });
    state = updateComposerTypingGuard(state, { type: "type", now: 1000 });
    expect(state.held).toBe(held);
    state = updateComposerTypingGuard(state, {
      type: "requests",
      requestIds: ["question"],
      now: 1100,
    });
    expect([...state.held]).toEqual([]);
    expect(state.held).toBe(held);
  });
});
