import { describe, expect, it } from "vite-plus/test";

import {
  estimateThreadFeedRowHeight,
  MAX_PERSISTED_ROWS,
  rememberThreadFeedRowHeight,
  seedThreadFeedRowHeights,
  snapshotThreadFeedRowHeights,
  type ThreadFeedRowLayout,
} from "./thread-feed-row-heights";

const layout: ThreadFeedRowLayout = { textKey: "16:1", width: 700, windowWidth: 1024 };
const row = { id: "message:1", type: "message:assistant" };
let threadSeed = 0;
const nextThread = () => `environment:thread-${threadSeed++}`;
const estimate = (thread: string, at: ThreadFeedRowLayout, target = row) =>
  estimateThreadFeedRowHeight(thread, at, target, () => 99);

describe("thread feed row heights", () => {
  it("estimates a remembered height before the fallback", () => {
    const thread = nextThread();
    expect(estimate(thread, layout)).toBe(99);
    rememberThreadFeedRowHeight(thread, layout, row, 312);
    expect(estimate(thread, layout)).toBe(312);
    expect(estimate(nextThread(), layout)).toBe(99);
    expect(estimate(thread, layout, { ...row, id: "message:2" })).toBe(99);
  });

  it("ignores a height remembered for another item type, width or text size", () => {
    const thread = nextThread();
    rememberThreadFeedRowHeight(thread, layout, row, 312);
    expect(estimate(thread, layout, { ...row, type: "message:assistant-progress" })).toBe(99);
    expect(estimate(thread, { ...layout, width: 500 })).toBe(99);
    expect(estimate(thread, { ...layout, textKey: "18:1" })).toBe(99);
  });

  it("matches on window width while the pane has not measured", () => {
    const thread = nextThread();
    rememberThreadFeedRowHeight(thread, layout, row, 312);
    expect(estimate(thread, { ...layout, width: 0 })).toBe(312);
    expect(estimate(thread, { ...layout, width: 0, windowWidth: 800 })).toBe(99);
  });

  it("drops the old layout's heights when a row measures in a new one", () => {
    const thread = nextThread();
    const other = { ...row, id: "message:2" };
    rememberThreadFeedRowHeight(thread, layout, row, 312);
    rememberThreadFeedRowHeight(thread, layout, other, 80);
    const narrow = { ...layout, width: 400 };
    rememberThreadFeedRowHeight(thread, narrow, row, 520);
    expect(estimate(thread, narrow)).toBe(520);
    expect(estimate(thread, narrow, other)).toBe(99);
    expect(estimate(thread, layout)).toBe(99);
  });

  it("keeps the most recently measured rows of a long thread", () => {
    const thread = nextThread();
    for (let index = 0; index < 501; index++) {
      rememberThreadFeedRowHeight(thread, layout, { ...row, id: `row:${index}` }, 50 + index);
    }
    expect(estimate(thread, layout, { ...row, id: "row:0" })).toBe(99);
    expect(estimate(thread, layout, { ...row, id: "row:1" })).toBe(51);
    expect(estimate(thread, layout, { ...row, id: "row:500" })).toBe(550);
  });

  it("persists the last rows in feed order, capped", () => {
    const thread = nextThread();
    const ids = Array.from({ length: 300 }, (_, index) => `row:${index}`);
    for (const id of [...ids].reverse())
      rememberThreadFeedRowHeight(thread, layout, { ...row, id }, 40);
    const rows = snapshotThreadFeedRowHeights(thread, ids)?.snapshot.rows ?? [];
    expect(rows).toHaveLength(MAX_PERSISTED_ROWS);
    expect(rows[0]?.[0]).toBe("row:100");
    expect(rows.at(-1)?.[0]).toBe("row:299");
  });

  it("seeds saved heights only for a thread not measured this session", () => {
    const thread = nextThread();
    const saved = { layout, rows: [[row.id, 200, row.type]] as const };
    seedThreadFeedRowHeights(thread, saved);
    expect(estimate(thread, layout)).toBe(200);
    rememberThreadFeedRowHeight(thread, layout, row, 240);
    seedThreadFeedRowHeights(thread, saved);
    expect(estimate(thread, layout)).toBe(240);
  });
});
