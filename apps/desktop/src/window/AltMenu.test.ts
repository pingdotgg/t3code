import { describe, expect, it, vi } from "vite-plus/test";

import { makeAltMenuTap, type AltMenuKeyInput } from "./AltMenu.ts";

function key(type: "keyDown" | "keyUp", k: string, code: string, isAutoRepeat = false) {
  return {
    type,
    key: k,
    code,
    control: false,
    shift: false,
    meta: false,
    isAutoRepeat,
  } satisfies AltMenuKeyInput;
}

function press(...inputs: AltMenuKeyInput[]) {
  const open = vi.fn();
  const tap = makeAltMenuTap(open);
  for (const input of inputs) tap.onKey(input);
  return open;
}

describe("makeAltMenuTap", () => {
  it("opens the menu on a lone Alt tap, even after auto-repeat", () => {
    const open = press(
      key("keyDown", "Alt", "AltLeft"),
      key("keyDown", "Alt", "AltLeft", true),
      key("keyUp", "Alt", "AltLeft"),
    );
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("does not open after an Alt shortcut", () => {
    const open = press(
      key("keyDown", "Alt", "AltLeft"),
      key("keyDown", "f", "KeyF"),
      key("keyUp", "f", "KeyF"),
      key("keyUp", "Alt", "AltLeft"),
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("does not open when both Alt keys are pressed together", () => {
    const open = press(
      key("keyDown", "Alt", "AltLeft"),
      key("keyDown", "Alt", "AltRight"),
      key("keyUp", "Alt", "AltLeft"),
      key("keyUp", "Alt", "AltRight"),
    );
    expect(open).not.toHaveBeenCalled();
  });
});
