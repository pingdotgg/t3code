import { SpaceBlockId, type SpaceBlock } from "@t2code/contracts/spaces";
import { describe, expect, it } from "vite-plus/test";

import { spaceHistoryPreviewBlocks } from "./previewBlocks";

const block = (id: string, parentId: string | null): SpaceBlock => ({
  id: SpaceBlockId.make(id),
  parentId: parentId === null ? null : SpaceBlockId.make(parentId),
  order: id,
  type: "paragraph",
  version: 1,
  content: { runs: [] },
});

describe("spaceHistoryPreviewBlocks", () => {
  it("moves a block whose parent is not shown to the top level and keeps the rest", () => {
    const shown = [block("a", null), block("b", "a"), block("c", "gone")];
    expect(spaceHistoryPreviewBlocks(shown).map((item) => item.parentId)).toEqual([
      null,
      "a",
      null,
    ]);
    expect(spaceHistoryPreviewBlocks(shown)[1]).toBe(shown[1]);
  });
});
