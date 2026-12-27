import { expect, it } from "vite-plus/test";

import { latinLetterKey, surfaceShortcutKey } from "./surfaceShortcutKey";

const capsLock = { getModifierState: (key: string) => key === "CapsLock" };

it("reads a non-Latin letter by its key and leaves Latin layouts as typed", () => {
  expect(surfaceShortcutKey({ key: "о", code: "KeyJ" })).toBe("j");
  expect(surfaceShortcutKey({ key: "ξ", code: "KeyJ" })).toBe("j");
  // Dvorak types "h" on the physical J key.
  expect(surfaceShortcutKey({ key: "h", code: "KeyJ" })).toBe("h");
  expect(surfaceShortcutKey({ key: "J", code: "KeyJ" })).toBe("j");
});

it("keeps the typed case, so Caps Lock and Shift letters stay apart from plain ones", () => {
  expect(latinLetterKey({ key: "j", code: "KeyJ" })).toBe("j");
  expect(latinLetterKey({ key: "J", code: "KeyJ", ...capsLock })).toBe("J");
  expect(latinLetterKey({ key: "о", code: "KeyJ" })).toBe("j");
  expect(latinLetterKey({ key: "О", code: "KeyJ", ...capsLock })).toBe("J");
  expect(latinLetterKey({ key: "О", code: "KeyJ", shiftKey: true })).toBe("J");
  // Hebrew has no case: Caps Lock alone counts as upper, as it does for a Latin letter.
  expect(latinLetterKey({ key: "ח", code: "KeyJ" })).toBe("j");
  expect(latinLetterKey({ key: "ח", code: "KeyJ", ...capsLock })).toBe("J");
  expect(latinLetterKey({ key: "h", code: "KeyJ" })).toBe("h");
  expect(latinLetterKey({ key: "ArrowDown", code: "ArrowDown" })).toBe("ArrowDown");
});
