import { describe, expect, it } from "vite-plus/test";
import ghosttyKeyHeader from "../../../../../native/libghostty-vt/include/ghostty/vt/key/event.h?raw";

import {
  ghosttyConsumedMods,
  ghosttyKeyForCode,
  ghosttyUnshiftedCodepoint,
} from "@t3tools/terminal-ghostty/keyCodes";

describe("ghosttyKeyForCode", () => {
  it("matches the pinned native key enum after the function keys", () => {
    const enumBody = ghosttyKeyHeader.slice(
      ghosttyKeyHeader.indexOf("GHOSTTY_KEY_UNIDENTIFIED"),
      ghosttyKeyHeader.indexOf("GHOSTTY_KEY_MAX_VALUE"),
    );
    const keys = [...enumBody.matchAll(/GHOSTTY_KEY_([A-Z0-9_]+)/g)].map((match) => match[1]);
    for (const [code, native] of [
      ["F24", "F24"],
      ["F25", "F25"],
      ["FnLock", "FN_LOCK"],
      ["PrintScreen", "PRINT_SCREEN"],
      ["ScrollLock", "SCROLL_LOCK"],
      ["Pause", "PAUSE"],
      ["Paste", "PASTE"],
    ]) {
      expect(keys).toContain(native);
      expect(ghosttyKeyForCode(code!)).toBe(keys.indexOf(native));
    }
  });
});

describe("ghosttyConsumedMods", () => {
  const shifted = { altKey: false, ctrlKey: false, key: "@", metaKey: false, shiftKey: true };

  it("only consumes a lone Shift producing a character", () => {
    expect(ghosttyConsumedMods(shifted)).toBe(1);
    expect(ghosttyConsumedMods({ ...shifted, ctrlKey: true })).toBe(0);
    expect(ghosttyConsumedMods({ ...shifted, key: "Tab" })).toBe(0);
    expect(ghosttyConsumedMods({ ...shifted, key: " " })).toBe(1);
    expect(ghosttyConsumedMods({ ...shifted, altKey: true }, "Linux x86_64")).toBe(0);
  });
});

describe("ghosttyUnshiftedCodepoint", () => {
  it("provides the logical base character for Kitty keyboard encoding", () => {
    expect(ghosttyUnshiftedCodepoint({ code: "KeyC", key: "c", shiftKey: false })).toBe(
      "c".codePointAt(0),
    );
    expect(ghosttyUnshiftedCodepoint({ code: "KeyC", key: "C", shiftKey: true })).toBe(
      "c".codePointAt(0),
    );
    expect(ghosttyUnshiftedCodepoint({ code: "Digit1", key: "!", shiftKey: true })).toBe(
      "1".codePointAt(0),
    );
    expect(ghosttyUnshiftedCodepoint({ code: "Slash", key: "?", shiftKey: true })).toBe(
      "/".codePointAt(0),
    );
    expect(ghosttyUnshiftedCodepoint({ code: "Digit1", key: "&", shiftKey: false })).toBe(
      "&".codePointAt(0),
    );
    expect(ghosttyUnshiftedCodepoint({ code: "Enter", key: "Enter", shiftKey: false })).toBe(0);
  });
});
