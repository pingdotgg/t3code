import { describe, expect, it } from "vite-plus/test";

import { composerMenuSearchKey, resolveComposerMenuActiveItemId } from "./composerMenuHighlight";

describe("resolveComposerMenuActiveItemId", () => {
  it("clears the active result while async results are empty and resolves against restored results", () => {
    const search = {
      highlightedItemId: "second",
      currentSearchKey: "path:src",
      highlightedSearchKey: "path:src",
    };
    const cleared = resolveComposerMenuActiveItemId({ ...search, items: [] });
    expect(cleared).toBeNull();
    expect(
      resolveComposerMenuActiveItemId({
        ...search,
        highlightedItemId: cleared,
        items: [{ id: "new-result" }, { id: "second" }],
      }),
    ).toBe("new-result");
  });
});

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
