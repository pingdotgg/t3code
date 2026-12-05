import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { stubGlobal } from "../test/render";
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

  it("keeps Shift held until both physical Shift keys are released", async () => {
    const shiftKeyStates: boolean[] = [];
    const unsubscribe = shortcutModifierStore.subscribe(() => {});
    try {
      for (const step of ["{ShiftLeft>}", "{ShiftRight>}", "{/ShiftLeft}", "{/ShiftRight}"]) {
        await userEvent.keyboard(step);
        shiftKeyStates.push(shortcutModifierStore.getSnapshot().shiftKey);
      }
    } finally {
      unsubscribe();
    }
    expect(shiftKeyStates).toEqual([true, true, true, false]);
  });

  it("drops a Shift key whose keyup was lost once another key reports Shift released", async () => {
    const unsubscribe = shortcutModifierStore.subscribe(() => {});
    try {
      await userEvent.keyboard("{ShiftLeft>}{ShiftRight>}");
      window.dispatchEvent(
        new KeyboardEvent("keyup", { key: "Shift", code: "ShiftRight", shiftKey: false }),
      );
      expect(shortcutModifierStore.getSnapshot().shiftKey).toBe(true);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA" }));
      expect(shortcutModifierStore.getSnapshot().shiftKey).toBe(false);
      await userEvent.keyboard("{/ShiftLeft}{/ShiftRight}");
    } finally {
      unsubscribe();
    }
  });

  it("clears Command when macOS reports its release without a renderer event", () => {
    let onRelease: (() => void) | undefined;
    using _bridge = stubGlobal("desktopBridge", {
      onMacCommandReset: (listener: () => void) => {
        onRelease = listener;
        return () => {
          onRelease = undefined;
        };
      },
    });
    const unsubscribe = shortcutModifierStore.subscribe(() => {});
    try {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", code: "ShiftLeft" }));
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", code: "MetaLeft", shiftKey: true }),
      );
      expect(shortcutModifierStore.getSnapshot().metaKey).toBe(true);

      onRelease?.();
      expect(shortcutModifierStore.getSnapshot()).toEqual({ ...emptyState(), shiftKey: true });

      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Meta", code: "MetaRight", shiftKey: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keyup", { key: "Meta", code: "MetaRight", shiftKey: true }),
      );
      expect(shortcutModifierStore.getSnapshot().metaKey).toBe(false);
    } finally {
      unsubscribe();
    }
  });
});
