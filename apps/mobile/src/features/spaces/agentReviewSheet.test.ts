import {
  SpaceBlockId,
  SpacePageId,
  type SpaceBlock,
  type SpacePageRevisionDiffResult,
  type SpaceRevisionBlockChange,
} from "@t2code/contracts/spaces";
import {
  spaceAgentReviewItems,
  spaceAgentRun,
  type SpaceAgentReviewState,
  type SpaceAgentRun,
} from "@t2code/client-runtime/spaces";
import { describe, expect, it } from "vite-plus/test";

import {
  rejectAllKeys,
  rejectAvailability,
  rejectKeys,
  reviewBlockMarkdown,
  reviewButton,
  reviewRows,
  undoRejectKeys,
} from "./agentReviewSheet";

const paragraph = (id: string, text: string): SpaceBlock => ({
  id: SpaceBlockId.make(id),
  parentId: null,
  version: 1,
  order: id,
  type: "paragraph",
  content: { runs: [{ text, marks: [] }] },
});
const change = (
  id: string,
  kind: SpaceRevisionBlockChange["change"],
  before: string | null,
  after: string | null,
): SpaceRevisionBlockChange => ({
  blockId: SpaceBlockId.make(id),
  change: kind,
  before: before === null ? null : paragraph(id, before),
  after: after === null ? null : paragraph(id, after),
});
const diffOf = (changes: readonly SpaceRevisionBlockChange[]): SpacePageRevisionDiffResult => ({
  status: "ready",
  pageId: SpacePageId.make("page-1"),
  fromRevision: 4,
  toRevision: 6,
  changes,
  total: changes.length,
  truncated: false,
});
const fresh: SpaceAgentReviewState = { run: "t:5:6", kept: [], rejected: [], done: false };
const run: SpaceAgentRun = {
  key: "t:5:6",
  actor: { kind: "agent", threadId: undefined, label: undefined },
  first: 5,
  last: 6,
  complete: true,
  current: 6,
};
const features = { agentReview: true, pageHistory: true, revisionActors: true } as const;

describe("reviewButton", () => {
  it("needs all three flags, a run and this device's memory", () => {
    expect(reviewButton({ features, run, state: fresh })).toBe("review");
    expect(reviewButton({ features, run, state: { ...fresh, done: true } })).toBe("again");
    expect(reviewButton({ features, run: null, state: fresh })).toBeNull();
    expect(reviewButton({ features, run, state: null })).toBeNull();
    expect(
      reviewButton({ features: { ...features, agentReview: undefined }, run, state: fresh }),
    ).toBeNull();
    expect(reviewButton({ features: undefined, run, state: fresh })).toBeNull();
  });

  it("offers nothing for an agent save that only changed the title or icon", () => {
    const titleOnly = spaceAgentRun({
      pageId: SpacePageId.make("page-1"),
      revision: 6,
      entries: [
        {
          revision: 6,
          createdAt: "2026-12-01T00:00:00.000Z",
          actor: { kind: "agent", label: "Outside" },
          blockIds: [],
          blockCount: 0,
        },
      ],
    });
    expect(reviewButton({ features, run: titleOnly, state: fresh })).toBeNull();
  });
});

describe("rejectAvailability", () => {
  it("asks to save first while the page has a draft or a save in flight", () => {
    expect(rejectAvailability({ canOperate: true, dirty: false, pending: false })).toBe("ready");
    expect(rejectAvailability({ canOperate: true, dirty: true, pending: false })).toBe(
      "save_first",
    );
    expect(rejectAvailability({ canOperate: true, dirty: false, pending: true })).toBe(
      "save_first",
    );
    expect(rejectAvailability({ canOperate: false, dirty: true, pending: false })).toBe(
      "forbidden",
    );
  });
});

describe("reviewRows", () => {
  const items = spaceAgentReviewItems({
    diff: diffOf([
      change("a", "changed", "old", "new"),
      change("b", "added", null, "fresh"),
      change("c", "removed", "gone", null),
      change("d", "changed", "x", "y"),
    ]),
    later: null,
    state: {
      ...fresh,
      kept: [SpaceBlockId.make("b")],
      rejected: [{ revision: 7, blockIds: [SpaceBlockId.make("c")] }],
    },
  });

  it("offers keep and reject on pending changes and undo on decided ones", () => {
    const rows = reviewRows(items, true);
    expect(rows.map((row) => [row.kind, row.keep, row.reject, row.undo])).toEqual([
      ["changed", true, true, null],
      ["added", false, false, "keep"],
      ["removed", false, false, "reject"],
      ["changed", true, true, null],
    ]);
  });

  it("leaves reject and undo reject out without permission", () => {
    const rows = reviewRows(items, false);
    expect(rows.map((row) => [row.keep, row.reject, row.undo])).toEqual([
      [true, false, null],
      [false, false, "keep"],
      [false, false, null],
      [true, false, null],
    ]);
  });

  it("shows no actions for a block edited since the run", () => {
    const edited = spaceAgentReviewItems({
      diff: diffOf([change("a", "changed", "old", "new")]),
      later: diffOf([change("a", "changed", "new", "newer")]),
      state: fresh,
    });
    const [row] = reviewRows(edited, true);
    expect([row?.item.state, row?.keep, row?.reject, row?.undo]).toEqual([
      "edited_since",
      false,
      false,
      null,
    ]);
  });
});

describe("restore keys", () => {
  it("rejects back to before the run, through its last save, for the chosen blocks", () => {
    expect(rejectKeys(run, [SpaceBlockId.make("a")])).toEqual({
      revision: 4,
      throughRevision: 6,
      blockIds: ["a"],
    });
    expect(rejectKeys(run, undefined)).toEqual({ revision: 4, throughRevision: 6 });
  });

  it("undoes a reject with the single save it made", () => {
    expect(undoRejectKeys(7)).toEqual({ revision: 6, throughRevision: 7 });
  });

  it("rejects every pending change, or sends no block ids when the run is too big", () => {
    const small = diffOf([change("a", "changed", "o", "n"), change("b", "added", null, "x")]);
    const items = spaceAgentReviewItems({ diff: small, later: null, state: fresh });
    expect(rejectAllKeys(run, items, small)).toEqual({
      keys: { revision: 4, throughRevision: 6, blockIds: ["a", "b"] },
      ids: ["a", "b"],
    });
    const big = { ...small, truncated: true };
    expect(rejectAllKeys(run, items, big)?.keys).toEqual({ revision: 4, throughRevision: 6 });
    const none = spaceAgentReviewItems({
      diff: small,
      later: null,
      state: { ...fresh, kept: [SpaceBlockId.make("a"), SpaceBlockId.make("b")] },
    });
    expect(rejectAllKeys(run, none, small)).toBeNull();
  });
});

describe("reviewBlockMarkdown", () => {
  it("prints a block as Markdown and an absent side as nothing", () => {
    expect(reviewBlockMarkdown(paragraph("a", "Hello"))).toBe("Hello");
    expect(reviewBlockMarkdown(null)).toBe("");
  });
});
