import { describe, expect, it } from "vite-plus/test";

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
