import { expect, it } from "vite-plus/test";

import { shortcutModifierStore } from "./shortcutModifierState";

it("tracks physical modifiers and clears a missed release on the next shortcut", () => {
  using _subscription = { [Symbol.dispose]: shortcutModifierStore.subscribe(() => {}) };
  const send = (type: "keydown" | "keyup", init: KeyboardEventInit) => {
    window.dispatchEvent(new KeyboardEvent(type, init));
    return shortcutModifierStore.getSnapshot();
  };
  const leftShift = { key: "Shift", code: "ShiftLeft" };
  const rightShift = { key: "Shift", code: "ShiftRight" };
  const meta = { key: "Meta", code: "MetaLeft" };

  send("keydown", leftShift);
  send("keydown", rightShift);
  expect(send("keyup", rightShift).shiftKey).toBe(true);

  // The window missed the left Shift release before Command was pressed.
  expect(send("keydown", meta)).toMatchObject({ metaKey: true, shiftKey: false });
  expect(send("keydown", { ...rightShift, metaKey: true })).toMatchObject({
    metaKey: true,
    shiftKey: true,
  });
  expect(send("keyup", { ...meta, metaKey: true, shiftKey: true })).toMatchObject({
    metaKey: false,
    shiftKey: true,
  });
  expect(send("keyup", { ...rightShift, shiftKey: true }).shiftKey).toBe(false);

  // A synthetic dictation paste can leave metaKey set on later real keys.
  expect(send("keydown", { key: "Enter", metaKey: true }).metaKey).toBe(false);
  send("keydown", meta);
  expect(send("keydown", { key: "a" }).metaKey).toBe(false);
});
