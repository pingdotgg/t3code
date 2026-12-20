import { describe, expect, it } from "vite-plus/test";

import {
  matchesKeybindingShortcut,
  matchesKeybindingShortcutModifiers,
  resolveEventKeys,
  type ShortcutEventLike,
} from "./keybindingMatching.ts";

const event = (key: string, overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...overrides,
});

const shortcut = (key: string) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: false,
});

describe("resolveEventKeys", () => {
  it("adds the physical letter when the layout types a non-Latin letter there", () => {
    const keys = resolveEventKeys(event("\u0446", { code: "KeyW" }));
    expect(keys.has("\u0446")).toBe(true);
    expect(keys.has("w")).toBe(true);
  });

  it("keeps the physical letter for Hebrew's apostrophe on the W key", () => {
    const hebrewCtrlW = event("'", { code: "KeyW", ctrlKey: true });
    expect(
      matchesKeybindingShortcut(hebrewCtrlW, { ...shortcut("w"), modKey: true }, "Win32"),
    ).toBe(true);
  });

  it("does not add the physical letter for a named key from a layout's navigation layer", () => {
    const keys = resolveEventKeys(
      event("ArrowRight", { code: "KeyF", ctrlKey: true, shiftKey: true }),
    );
    expect(keys.has("arrowright")).toBe(true);
    expect(keys.has("f")).toBe(false);
  });
});

describe("matchesKeybindingShortcutModifiers", () => {
  const modifiers = (m: Partial<ShortcutEventLike>) => ({ ...event(""), ...m });
  const modS = { ...shortcut("s"), modKey: true };

  it("maps modKey to meta on mac and ctrl elsewhere", () => {
    expect(matchesKeybindingShortcutModifiers(modifiers({ metaKey: true }), modS, "MacIntel")).toBe(
      true,
    );
    expect(matchesKeybindingShortcutModifiers(modifiers({ ctrlKey: true }), modS, "MacIntel")).toBe(
      false,
    );
    expect(matchesKeybindingShortcutModifiers(modifiers({ ctrlKey: true }), modS, "Win32")).toBe(
      true,
    );
    expect(matchesKeybindingShortcutModifiers(modifiers({ metaKey: true }), modS, "Win32")).toBe(
      false,
    );
  });

  it("rejects an extra modifier", () => {
    const ctrlShiftS = { ...shortcut("s"), ctrlKey: true, shiftKey: true };
    expect(
      matchesKeybindingShortcutModifiers(
        modifiers({ ctrlKey: true, shiftKey: true, altKey: true }),
        ctrlShiftS,
        "Win32",
      ),
    ).toBe(false);
  });
});

describe("matchesKeybindingShortcut", () => {
  it("does not read Dvorak Cmd+, (the comma on the W key) as Cmd+W on macOS", () => {
    const dvorakCmdComma = event(",", { code: "KeyW", metaKey: true });
    expect(
      matchesKeybindingShortcut(dvorakCmdComma, { ...shortcut("w"), modKey: true }, "MacIntel"),
    ).toBe(false);
    expect(
      matchesKeybindingShortcut(dvorakCmdComma, { ...shortcut(","), modKey: true }, "MacIntel"),
    ).toBe(true);
    const dvorakCmdSemicolon = event(";", { code: "KeyZ", metaKey: true });
    expect(
      matchesKeybindingShortcut(dvorakCmdSemicolon, { ...shortcut("z"), modKey: true }, "MacIntel"),
    ).toBe(false);
  });

  it("treats AltGraph text entry as typing, not a Ctrl+Alt chord, off macOS", () => {
    const ctrlAltEuro = { ...shortcut("€"), ctrlKey: true, altKey: true };
    const typed = event("€", { ctrlKey: true, altKey: true });
    const altGraph = { ...typed, getModifierState: (k: "AltGraph") => k === "AltGraph" };

    expect(matchesKeybindingShortcut(typed, ctrlAltEuro, "Win32")).toBe(true);
    expect(matchesKeybindingShortcut(altGraph, ctrlAltEuro, "Win32")).toBe(false);
    expect(matchesKeybindingShortcut(altGraph, ctrlAltEuro, "MacIntel")).toBe(true);
  });

  it("rejects standalone AltGraph ASCII input for unmodified shortcuts off macOS", () => {
    const getModifierState = (k: "AltGraph") => k === "AltGraph";
    const bareL = shortcut("l");
    const altGrL = event("l", { code: "KeyL", getModifierState });

    expect(matchesKeybindingShortcut(altGrL, bareL, "Linux")).toBe(false);
    expect(matchesKeybindingShortcut(altGrL, bareL, "Win32")).toBe(false);
    expect(matchesKeybindingShortcut(event("l", { code: "KeyL" }), bareL, "Linux")).toBe(true);

    const ctrlAltE = { ...shortcut("e"), ctrlKey: true, altKey: true };
    const conflatedCtrlAltE = event("e", {
      code: "KeyE",
      ctrlKey: true,
      altKey: true,
      getModifierState,
    });
    expect(matchesKeybindingShortcut(conflatedCtrlAltE, ctrlAltE, "Win32")).toBe(true);
  });

  it("matches Ctrl+Numpad2 that Electron on Wayland reports as Unidentified", () => {
    const ctrl2 = { ...shortcut("2"), ctrlKey: true };
    const ctrlNumpad2 = event("Unidentified", { code: "Numpad2", ctrlKey: true });

    expect(matchesKeybindingShortcut(ctrlNumpad2, ctrl2, "Linux")).toBe(true);
  });
});
