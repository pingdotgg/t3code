import type { QuitShortcutHintEvent } from "@t3tools/contracts";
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
  it("clears held modifiers when the desktop quit shortcut hint ends", () => {
    let emitQuitHint: (hint: QuitShortcutHintEvent) => void = () => {};
    window.desktopBridge = {
      onQuitShortcut: (listener: (hint: QuitShortcutHintEvent) => void) => {
        emitQuitHint = listener;
        return () => {};
      },
    } as unknown as NonNullable<typeof window.desktopBridge>;
    using _subscription = {
      unsubscribe: shortcutModifierStore.subscribe(() => {}),
      [Symbol.dispose]() {
        this.unsubscribe();
        delete window.desktopBridge;
      },
    };

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Control", code: "ControlLeft", ctrlKey: true }),
    );
    expect(shortcutModifierStore.getSnapshot().ctrlKey).toBe(true);

    emitQuitHint({ state: "up" });
    expect(shortcutModifierStore.getSnapshot()).toEqual(emptyState());
  });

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
});
