import { describe, expect, it } from "vite-plus/test";

import {
  shortcutModifierStateAfterKeyboardEvent,
  shortcutModifierStore,
  type ShortcutModifierState,
} from "./shortcutModifierState";

const emptyState = (): ShortcutModifierState => ({
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
});

function keyboardEventLike(type: "keydown" | "keyup", init: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    type,
    key: "",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...init,
  } as KeyboardEvent;
}

describe("shortcutModifierState", () => {
  it("tracks bare modifier keydown and keyup events explicitly", () => {
    let state = emptyState();
    state = shortcutModifierStateAfterKeyboardEvent(
      state,
      keyboardEventLike("keydown", {
        key: "Meta",
        metaKey: false,
      }),
    );
    expect(state).toEqual({
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });

    state = shortcutModifierStateAfterKeyboardEvent(
      state,
      keyboardEventLike("keydown", {
        key: "Shift",
        metaKey: true,
        shiftKey: false,
      }),
    );
    expect(state).toEqual({
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: true,
    });

    state = shortcutModifierStateAfterKeyboardEvent(
      state,
      keyboardEventLike("keyup", {
        key: "Meta",
        metaKey: true,
        shiftKey: true,
      }),
    );
    expect(state).toEqual({
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: true,
    });

    state = shortcutModifierStateAfterKeyboardEvent(
      state,
      keyboardEventLike("keyup", {
        key: "Shift",
        shiftKey: true,
      }),
    );
    expect(state).toEqual({
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });
  });

  it("ignores poisoned modifier flags on non-modifier keys", () => {
    // Synthetic dictation paste can poison later real key events with metaKey=true.
    const state = shortcutModifierStateAfterKeyboardEvent(
      emptyState(),
      keyboardEventLike("keydown", { key: "Enter", metaKey: true }),
    );
    expect(state).toEqual(emptyState());
  });

  it("clears a held modifier when a non-modifier key reports it released", () => {
    const heldMeta: ShortcutModifierState = {
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    };
    const state = shortcutModifierStateAfterKeyboardEvent(
      heldMeta,
      keyboardEventLike("keydown", { key: "a", metaKey: false }),
    );
    expect(state).toEqual(emptyState());
  });

  it.each([
    {
      name: "the first release reports the other Shift still held",
      events: [
        ["keydown", "ShiftLeft", true],
        ["keydown", "ShiftRight", true],
        ["keyup", "ShiftLeft", true],
        ["keyup", "ShiftRight", false],
      ],
      expected: [true, true, true, false],
    },
    {
      name: "the final release carries a stale Shift flag",
      events: [
        ["keydown", "ShiftLeft", true],
        ["keydown", "ShiftRight", true],
        ["keyup", "ShiftLeft", true],
        ["keyup", "ShiftRight", true],
      ],
      expected: [true, true, true, false],
    },
    {
      name: "both releases arrive as one keyup, then Shift is tapped",
      events: [
        ["keydown", "ShiftLeft", true],
        ["keydown", "ShiftRight", true],
        ["keyup", "ShiftRight", false],
        ["keydown", "ShiftRight", true],
        ["keyup", "ShiftRight", true],
      ],
      expected: [true, true, false, true, false],
    },
  ] as const)(
    "keeps Shift held only while a Shift key is down when $name",
    ({ events, expected }) => {
      const shiftKeyStates: boolean[] = [];
      const unsubscribe = shortcutModifierStore.subscribe(() => {});
      try {
        for (const [type, code, shiftKey] of events) {
          window.dispatchEvent(new KeyboardEvent(type, { key: "Shift", code, shiftKey }));
          shiftKeyStates.push(shortcutModifierStore.getSnapshot().shiftKey);
        }
      } finally {
        unsubscribe();
      }
      expect(shiftKeyStates).toEqual(expected);
    },
  );
});
