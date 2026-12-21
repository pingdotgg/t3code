import { describe, expect, it } from "vite-plus/test";

import {
  isMacPlatform,
  matchesKeybindingShortcut,
  matchesKeybindingShortcutModifiers,
  resolveEventKeys,
  shortcutKeyFromEvent,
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

describe("isMacPlatform", () => {
  it("matches navigator.platform values for Apple devices only", () => {
    expect(isMacPlatform("MacIntel")).toBe(true);
    expect(isMacPlatform("iPad")).toBe(true);
    expect(isMacPlatform("darwin")).toBe(false);
    expect(isMacPlatform("Linux x86_64")).toBe(false);
  });
});

describe("shortcutKeyFromEvent", () => {
  it("falls back to the physical code when the key is unidentified", () => {
    expect(shortcutKeyFromEvent(event("Unidentified", { code: "Comma" }))).toBe(",");
  });

  it("keeps an unshifted + as a zoom key unless it came from a digit row", () => {
    expect(shortcutKeyFromEvent(event("+", { code: "Equal" }))).toBe("+");
    expect(shortcutKeyFromEvent(event("+", { code: "Digit1" }))).toBe("1");
    expect(shortcutKeyFromEvent(event("+", { code: "Equal", shiftKey: true }))).toBe("=");
  });
});

describe("resolveEventKeys", () => {
  it("keeps a shortcut symbol typed on a letter key as the symbol, not the letter", () => {
    const keys = resolveEventKeys(event(",", { code: "KeyW", metaKey: true }));
    expect([...keys]).toEqual([","]);
  });

  it("keeps the physical letter for punctuation on a non-Latin layout's letter key", () => {
    const keys = resolveEventKeys(event("'", { code: "KeyW", ctrlKey: true }));
    expect(keys.has("w")).toBe(true);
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

describe("shortcutKeyFromEvent", () => {
  const usMacOptionShiftGlyphs = "ÅıÇÎ´Ï˝ÓˆÔ\uf8ffÒÂ˜Ø∏Œ‰Íˇ¨◊„˛Á¸";

  it("records macOS US Option+Shift+letter as the letter", () => {
    [...usMacOptionShiftGlyphs].forEach((glyph, index) => {
      const letter = String.fromCharCode(97 + index);
      const code = `Key${letter.toUpperCase()}`;
      const pressed = event(glyph, { code, metaKey: true, altKey: true, shiftKey: true });
      expect(shortcutKeyFromEvent(pressed)).toBe(letter);
    });
  });

  it("keeps an Option+Shift glyph typed on another key or without Option", () => {
    expect(shortcutKeyFromEvent(event("Å", { code: "KeyB", altKey: true, shiftKey: true }))).toBe(
      "å",
    );
    expect(shortcutKeyFromEvent(event("Å", { code: "KeyA", shiftKey: true }))).toBe("å");
  });
});
