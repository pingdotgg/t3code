import { describe, expect, it, vi } from "vite-plus/test";

import { isTypingInPage, makeAltMenuTap } from "./AltMenuTap.ts";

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
  it("treats a key still repeating after refocus as part of the chord", () => {
    const open = vi.fn();
    const tap = makeAltMenuTap(open);
    tap.onKey(key("keyDown", "f", "KeyF"));
    tap.reset();
    tap.onKey(key("keyDown", "f", "KeyF", true));
    tap.onKey(key("keyDown", "Alt", "AltLeft"));
    tap.onKey(key("keyUp", "Alt", "AltLeft"));
    expect(open).not.toHaveBeenCalled();

    tap.onKey(key("keyUp", "f", "KeyF"));
    tap.onKey(key("keyDown", "Alt", "AltLeft"));
    tap.onKey(key("keyUp", "Alt", "AltLeft"));
    expect(open).toHaveBeenCalledTimes(1);
  });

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
});

describe("isTypingInPage", () => {
  const page = (answer: Promise<unknown>) => ({
    executeJavaScriptInIsolatedWorld: vi.fn(() => answer),
  });

  it("reports a focused text field, so a grabbed Alt+<key> leaves the composer focused", async () => {
    await expect(isTypingInPage(page(Promise.resolve(true)))).resolves.toBe(true);
  });

  it("reports no text field, so the tap still opens the menu", async () => {
    await expect(isTypingInPage(page(Promise.resolve(false)))).resolves.toBe(false);
  });

  it("opens the menu when the page check fails", async () => {
    await expect(isTypingInPage(page(Promise.reject(new Error("gone"))))).resolves.toBe(false);
  });

  it("opens the menu when the page does not answer in time", async () => {
    await expect(isTypingInPage(page(new Promise(() => {})), 10)).resolves.toBe(false);
  });
});
