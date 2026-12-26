import { describe, expect, it } from "vite-plus/test";

import { unsyncedHomeWidgetEdits } from "./homeWidgets.ts";

describe("unsyncedHomeWidgetEdits", () => {
  const elements = [{ type: "list", toggleable: true, items: [{ text: "Ship" }] }] as const;

  it("counts an unchecked tap as landed on an item without a done flag", () => {
    const edit = { rev: 1, items: { "0.0": { text: "Ship", done: false } } };

    expect(unsyncedHomeWidgetEdits(elements, edit, true).items).toEqual([]);
    expect(unsyncedHomeWidgetEdits(elements, edit, false).items).toHaveLength(1);
  });
});
