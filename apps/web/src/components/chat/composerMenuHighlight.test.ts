import { describe, expect, it } from "vite-plus/test";

import { composerMenuSearchKey, resolveComposerMenuActiveItemId } from "./composerMenuHighlight";

describe("composerMenuSearchKey", () => {
  const trigger = { kind: "path", query: "Onb " };

  it("changes when notes start leading the list, so the highlight returns to the first row", () => {
    const filesOnly = composerMenuSearchKey({
      listId: "list",
      trigger,
      items: [{ type: "path" }],
    });
    const notesFirst = composerMenuSearchKey({
      listId: "list",
      trigger,
      items: [{ type: "note" }, { type: "path" }],
    });
    expect(notesFirst).not.toBe(filesOnly);
    expect(
      resolveComposerMenuActiveItemId({
        items: [{ id: "note" }, { id: "file" }],
        highlightedItemId: "file",
        currentSearchKey: notesFirst,
        highlightedSearchKey: filesOnly,
      }),
    ).toBe("note");
  });

  it("stays the same for one query while the list order is unchanged", () => {
    const items = [{ type: "note" }, { type: "path" }];
    expect(
      composerMenuSearchKey({ listId: "list", trigger: { kind: "path", query: "onb" }, items }),
    ).toBe(
      composerMenuSearchKey({ listId: "list", trigger: { kind: "path", query: " ONB" }, items }),
    );
  });
});
