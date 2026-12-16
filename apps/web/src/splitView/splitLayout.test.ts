import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { DraftId } from "../composerDraftStore";
import type { ThreadRouteTarget } from "../threadRoutes";
import {
  appendColumn,
  canInsert,
  EMPTY_LAYOUT,
  findPaneByTarget,
  insertPane,
  neighborPane,
  paneCount,
  removePane,
  resizeColumns,
  type SplitLayout,
  splitSingle,
  swapActivePane,
} from "./splitLayout";

const env = "env-1" as EnvironmentId;
const thread = (id: string): ThreadRouteTarget => ({
  kind: "server",
  threadRef: scopeThreadRef(env, ThreadId.make(id)),
});

const two = (side: "left" | "right" | "top" | "bottom" = "right") =>
  splitSingle(thread("a"), side, thread("b"), {
    current: "pa",
    added: "pb",
    columns: ["c1", "c2"],
  });

/** A layout of `columns` columns, each with `rows` panes. */
function grid(columns: number, rows: number): SplitLayout {
  return {
    activePaneId: "p0-0",
    columns: Array.from({ length: columns }, (_, c) => ({
      id: `c${c}`,
      size: 1 / columns,
      panes: Array.from({ length: rows }, (_, r) => ({
        id: `p${c}-${r}`,
        target: thread(`t${c}-${r}`),
        size: 1 / rows,
      })),
    })),
  };
}

const sizes = (values: readonly { size: number }[]) => values.map((value) => value.size);
const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

describe("splitLayout", () => {
  it("splitSingle right gives two columns of 0.5, added pane active", () => {
    const layout = two("right");
    expect(layout.columns.map((column) => column.panes.map((pane) => pane.id))).toEqual([
      ["pa"],
      ["pb"],
    ]);
    expect(sizes(layout.columns)).toEqual([0.5, 0.5]);
    expect(layout.activePaneId).toBe("pb");
  });

  it("splitSingle left puts the added pane first", () => {
    expect(two("left").columns.map((column) => column.panes[0]!.id)).toEqual(["pb", "pa"]);
  });

  it("insertPane bottom stacks in the same column, heights 0.5/0.5", () => {
    const layout = insertPane(two(), { paneId: "pb", side: "bottom" }, thread("c"), "pc")!;
    expect(layout.columns).toHaveLength(2);
    expect(layout.columns[1]!.panes.map((pane) => pane.id)).toEqual(["pb", "pc"]);
    expect(sizes(layout.columns[1]!.panes)).toEqual([0.5, 0.5]);
    expect(layout.activePaneId).toBe("pc");
  });

  it("insertPane top stacks above the pane", () => {
    const layout = insertPane(two(), { paneId: "pb", side: "top" }, thread("c"), "pc")!;
    expect(layout.columns[1]!.panes.map((pane) => pane.id)).toEqual(["pc", "pb"]);
  });

  it("insertPane right of a middle column inserts between columns", () => {
    const three = insertPane(two(), { paneId: "pb", side: "right" }, thread("c"), "pc")!;
    const layout = insertPane(three, { paneId: "pb", side: "right" }, thread("d"), "pd")!;
    expect(layout.columns.map((column) => column.panes[0]!.id)).toEqual(["pa", "pb", "pd", "pc"]);
    expect(sum(sizes(layout.columns))).toBeCloseTo(1);
  });

  it("insertPane refuses a 6th column", () => {
    expect(insertPane(grid(5, 1), { paneId: "p0-0", side: "right" }, thread("x"), "x")).toBeNull();
  });

  it("insertPane refuses a 6th row", () => {
    expect(insertPane(grid(1, 5), { paneId: "p0-0", side: "bottom" }, thread("x"), "x")).toBeNull();
  });

  it("insertPane refuses an 11th pane", () => {
    const full = grid(5, 2);
    expect(paneCount(full)).toBe(10);
    for (const side of ["left", "right", "top", "bottom"] as const) {
      expect(insertPane(full, { paneId: "p0-0", side }, thread("x"), "x")).toBeNull();
    }
  });

  it("canInsert matches insertPane for the limit cases", () => {
    expect(canInsert(grid(5, 1), "p0-0", "right")).toBe(false);
    expect(canInsert(grid(5, 1), "p0-0", "bottom")).toBe(true);
    expect(canInsert(grid(1, 5), "p0-0", "bottom")).toBe(false);
    expect(canInsert(grid(1, 5), "p0-0", "left")).toBe(true);
    expect(canInsert(grid(5, 2), "p0-0", "top")).toBe(false);
  });

  it("removePane drops an emptied column and renormalizes widths to sum 1", () => {
    const three = insertPane(two(), { paneId: "pb", side: "right" }, thread("c"), "pc")!;
    const layout = removePane(three, "pb");
    expect(layout.columns.map((column) => column.panes[0]!.id)).toEqual(["pa", "pc"]);
    expect(sum(sizes(layout.columns))).toBeCloseTo(1);
  });

  it("removePane of the active pane activates the pane below, else above, else the neighbour column", () => {
    const stacked = insertPane(
      insertPane(two(), { paneId: "pb", side: "bottom" }, thread("c"), "pc")!,
      { paneId: "pc", side: "bottom" },
      thread("d"),
      "pd",
    )!;
    expect(removePane({ ...stacked, activePaneId: "pc" }, "pc").activePaneId).toBe("pd");
    expect(removePane({ ...stacked, activePaneId: "pd" }, "pd").activePaneId).toBe("pc");
    expect(removePane({ ...two(), activePaneId: "pb" }, "pb").activePaneId).toBe("pa");
  });

  it("removePane keeps the active pane when another is removed", () => {
    expect(removePane({ ...two(), activePaneId: "pa" }, "pb").activePaneId).toBe("pa");
  });

  it("findPaneByTarget matches server and draft targets by key", () => {
    const draft: ThreadRouteTarget = { kind: "draft", draftId: "draft-1" as DraftId };
    const layout = appendColumn(two(), draft, "pd")!;
    expect(findPaneByTarget(layout, thread("b"))?.id).toBe("pb");
    expect(findPaneByTarget(layout, { kind: "draft", draftId: "draft-1" as DraftId })?.id).toBe(
      "pd",
    );
    expect(findPaneByTarget(layout, thread("zzz"))).toBeNull();
  });

  it("appendColumn refuses past the column limit", () => {
    expect(appendColumn(grid(5, 1), thread("x"), "x")).toBeNull();
  });

  it("resizeColumns clamps at min", () => {
    const layout = resizeColumns(two(), 0, 0.45, 0.1);
    expect(sizes(layout.columns)[1]).toBeCloseTo(0.1);
    expect(sizes(layout.columns)[0]).toBeCloseTo(0.9);
  });

  it("repeated inserts share space equally", () => {
    let layout = two();
    for (const id of ["p3", "p4", "p5"]) layout = appendColumn(layout, thread(id), id)!;
    for (const size of sizes(layout.columns)) expect(size).toBeCloseTo(0.2);
    const stacked = insertPane(layout, { paneId: "p5", side: "bottom" }, thread("p6"), "p6")!;
    const rows = insertPane(stacked, { paneId: "p6", side: "bottom" }, thread("p7"), "p7")!;
    for (const size of sizes(rows.columns.at(-1)!.panes)) expect(size).toBeCloseTo(1 / 3);
  });

  it("resizeColumns leaves a pair narrower than two minimums alone", () => {
    const narrow = resizeColumns(grid(5, 1), 0, 0.05, 0.25);
    for (const size of sizes(narrow.columns)) expect(size).toBeCloseTo(0.2);
  });

  it("EMPTY_LAYOUT has no panes", () => {
    expect(paneCount(EMPTY_LAYOUT)).toBe(0);
  });
});

describe("neighborPane and swapActivePane", () => {
  it("finds the adjacent column and stops at the edge", () => {
    const layout = two();
    expect(neighborPane(layout, "pa", "right")?.id).toBe("pb");
    expect(neighborPane(layout, "pb", "left")?.id).toBe("pa");
    expect(neighborPane(layout, "pa", "left")).toBeNull();
    expect(neighborPane(layout, "pb", "right")).toBeNull();
  });

  it("swaps targets and keeps the active thread active", () => {
    const swapped = swapActivePane({ ...two(), activePaneId: "pa" });
    const panes = swapped.columns.flatMap((column) => column.panes);
    expect(panes.map((pane) => pane.id)).toEqual(["pa", "pb"]);
    expect(panes[0]!.target).toEqual(thread("b"));
    expect(panes[1]!.target).toEqual(thread("a"));
    expect(swapped.activePaneId).toBe("pb");
  });
});
