import { expect, it } from "vite-plus/test";

import { holdComposerMenuItemIndex } from "./composerMenuHighlight";

it("holds the highlighted row at its index when later results reorder the list", () => {
  const ids = (items: ReadonlyArray<{ id: string }>) => items.map((item) => item.id).join("");
  const rows = (order: string) => Array.from(order, (id) => ({ id }));

  expect(ids(holdComposerMenuItemIndex(rows("XABCD"), "B", 1))).toBe("XBACD");
  // A row rescued past the thread cutoff arrives in the last thread slot.
  expect(ids(holdComposerMenuItemIndex(rows("VWXYB"), "B", 1))).toBe("VBWXY");
  expect(ids(holdComposerMenuItemIndex(rows("AB"), "B", 4))).toBe("AB");
  expect(ids(holdComposerMenuItemIndex(rows("XAC"), "B", 1))).toBe("XAC");
  expect(ids(holdComposerMenuItemIndex(rows("XAB"), null, 1))).toBe("XAB");
});
