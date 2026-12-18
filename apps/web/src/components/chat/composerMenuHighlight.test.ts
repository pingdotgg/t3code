import { expect, it } from "vite-plus/test";

import { holdComposerMenuItemIndex } from "./composerMenuHighlight";

it("holds the highlighted row at its place from the end when later results change the list", () => {
  const ids = (items: ReadonlyArray<{ id: string }>) => items.map((item) => item.id).join("");
  const rows = (order: string) => Array.from(order, (id) => ({ id }));

  // Same length, reordered: B was second of five.
  expect(ids(holdComposerMenuItemIndex(rows("XABCD"), "B", 3))).toBe("XBACD");
  // A row rescued past the thread cutoff arrives in the last thread slot.
  expect(ids(holdComposerMenuItemIndex(rows("VWXYB"), "B", 3))).toBe("VBWXY");
  // The list grows upward, so a last row stays last whichever end the new rows join.
  expect(ids(holdComposerMenuItemIndex(rows("XAB"), "B", 0))).toBe("XAB");
  expect(ids(holdComposerMenuItemIndex(rows("ABF"), "B", 0))).toBe("AFB");
  expect(ids(holdComposerMenuItemIndex(rows("AB"), "B", 4))).toBe("BA");
  expect(ids(holdComposerMenuItemIndex(rows("XAC"), "B", 1))).toBe("XAC");
  expect(ids(holdComposerMenuItemIndex(rows("XAB"), null, 1))).toBe("XAB");
});
