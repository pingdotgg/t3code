import { describe, expect, it, vi } from "vite-plus/test";

import { makeAltMenuTap } from "./AltMenuTap.ts";

const key = (type: "keyDown" | "keyUp", k: string, code: string, isAutoRepeat = false) => ({
  type,
  key: k,
  code,
  control: false,
  shift: false,
  meta: false,
  isAutoRepeat,
});

function press(...inputs: ReturnType<typeof key>[]) {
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

  it("does not open after an Alt chord", () => {
    const open = press(
      key("keyDown", "Alt", "AltLeft"),
      key("keyDown", "f", "KeyF"),
      key("keyUp", "f", "KeyF"),
      key("keyUp", "Alt", "AltLeft"),
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("does not open when another key was already held", () => {
    const open = press(
      key("keyDown", "f", "KeyF"),
      key("keyDown", "Alt", "AltLeft"),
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

  it("forgets keys held when the window lost focus", () => {
    const open = vi.fn();
    const tap = makeAltMenuTap(open);
    tap.onKey(key("keyDown", "f", "KeyF"));
    tap.reset();
    tap.onKey(key("keyDown", "Alt", "AltLeft"));
    tap.onKey(key("keyUp", "Alt", "AltLeft"));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("reports armed state transitions only when arming or disarming", () => {
    const open = vi.fn();
    const armedStates: boolean[] = [];
    const tap = makeAltMenuTap(open, (armed) => armedStates.push(armed));
    tap.onKey(key("keyDown", "Alt", "AltLeft"));
    tap.onKey(key("keyDown", "Alt", "AltLeft", true));
    tap.disarm();
    tap.disarm();
    tap.onKey(key("keyUp", "Alt", "AltLeft"));
    tap.onKey(key("keyDown", "Alt", "AltLeft"));
    tap.onKey(key("keyUp", "Alt", "AltLeft"));
    expect(armedStates).toEqual([true, false, true, false]);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
