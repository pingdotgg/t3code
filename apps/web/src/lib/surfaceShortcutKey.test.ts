import { expect, it } from "vite-plus/test";

import { surfaceShortcutKey } from "./surfaceShortcutKey";

it("reads a non-Latin letter by its key and leaves Latin layouts as typed", () => {
  expect(surfaceShortcutKey({ key: "о", code: "KeyJ" })).toBe("j");
  expect(surfaceShortcutKey({ key: "ξ", code: "KeyJ" })).toBe("j");
  // Dvorak types "h" on the physical J key.
  expect(surfaceShortcutKey({ key: "h", code: "KeyJ" })).toBe("h");
  expect(surfaceShortcutKey({ key: "J", code: "KeyJ" })).toBe("j");
});
