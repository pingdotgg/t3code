import { describe, expect, it } from "vite-plus/test";
import {
  SpaceBlockId,
  SpacePageId,
  type SpaceBlock,
  type SpaceRevisionBlockChange,
  type SpacePageRevisionEntry,
} from "@t2code/contracts/spaces";

import { historyPreview, historyRows } from "./historySheet";

const pageId = SpacePageId.make("page-1");
const entry = (revision: number): SpacePageRevisionEntry => ({
  revision,
  createdAt: "2026-01-01T00:00:00.000Z",
  actor: null,
  blockIds: [],
  blockCount: 1,
});
const paragraph = (id: string, text: string): SpaceBlock => ({
  id: SpaceBlockId.make(id),
  parentId: null,
  version: 1,
  order: id,
  type: "paragraph",
  content: { runs: [{ text, marks: [] }] },
});

describe("historyRows", () => {
  it("marks the page as it is now, the versions still kept and the ones behind a gap", () => {
    const rows = historyRows({
      pageId,
      revision: 9,
      entries: [entry(9), entry(8), entry(6), entry(5)],
    });
    expect(rows.map((row) => [row.entry.revision, row.state])).toEqual([
      [9, "current"],
      [8, "kept"],
      [6, "gone"],
      [5, "gone"],
    ]);
  });
});

describe("historyPreview", () => {
  const ready = (changes: readonly SpaceRevisionBlockChange[]) =>
    ({
      status: "ready",
      pageId,
      fromRevision: 3,
      toRevision: 5,
      total: changes.length,
      changes,
      truncated: false,
    }) as const;

  it("shows the before side of changed and removed blocks, not what was added since", () => {
    const preview = historyPreview(
      ready([
        {
          blockId: SpaceBlockId.make("a"),
          change: "changed",
          before: paragraph("a", "Old"),
          after: paragraph("a", "New"),
        },
        {
          blockId: SpaceBlockId.make("b"),
          change: "removed",
          before: paragraph("b", "Gone"),
          after: null,
        },
        {
          blockId: SpaceBlockId.make("c"),
          change: "added",
          before: null,
          after: paragraph("c", "Fresh"),
        },
      ]),
    );
    expect(preview?.markdown).toBe("Old\n\nGone");
    expect(preview?.counts).toEqual({ changed: 1, added: 1, removed: 1, moved: 0 });
  });

  it("has nothing to show for an expired comparison", () => {
    expect(historyPreview({ status: "unavailable", pageId, reason: "expired" })).toBeNull();
  });
});
