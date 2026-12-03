import { describe, expect, it } from "vite-plus/test";

import {
  applySplitDrag,
  clampDividerPosition,
  oppositeSplitSide,
  resolveSplitWidths,
  resolveVisibleSplitWidths,
  splitPaneStorageKey,
  toggleSplitCollapse,
} from "./rightPanelSplit.logic";

const fit = {
  containerWidth: 1000,
  dividerWidth: 6,
  minPaneWidth: 240,
  defaultLeftWidth: 360,
  defaultRightWidth: 360,
} as const;

describe("splitPaneStorageKey", () => {
  it("derives one stable key per pane from the thread-scoped base key", () => {
    const base = "t3code:preview-panel-width:env:thread";
    expect(splitPaneStorageKey(base, "left")).toBe(`${base}:left`);
    expect(splitPaneStorageKey(base, "right")).toBe(`${base}:right`);
    expect(splitPaneStorageKey(base, "left")).not.toBe(splitPaneStorageKey(base, "right"));
  });

  it("oppositeSplitSide only ever returns the other pane", () => {
    expect(oppositeSplitSide("left")).toBe("right");
    expect(oppositeSplitSide("right")).toBe("left");
  });
});

describe("resolveSplitWidths", () => {
  it("scales saved widths to the row without changing their ratio", () => {
    expect(resolveSplitWidths({ ...fit, left: 400, right: 600 })).toEqual({
      left: 398,
      right: 596,
    });
  });

  it("fills the row instead of leaving dead space when saved widths are small", () => {
    expect(resolveSplitWidths({ ...fit, left: 100, right: 100 })).toEqual({
      left: 497,
      right: 497,
    });
  });

  it("keeps both panes at the minimum when a tiny request would starve one", () => {
    const widths = resolveSplitWidths({ ...fit, left: 1, right: 1, minPaneWidth: 300 });
    expect(widths.left).toBeGreaterThanOrEqual(300);
    expect(widths.right).toBeGreaterThanOrEqual(300);
    expect(widths.left + widths.right).toBe(994);
  });

  it("divides evenly when the row cannot fit both minimums", () => {
    expect(resolveSplitWidths({ ...fit, containerWidth: 100, left: 900, right: 100 })).toEqual({
      left: 47,
      right: 47,
    });
  });

  it("falls back to defaults for NaN, negative, and missing saved widths", () => {
    const fromNaN = resolveSplitWidths({ ...fit, left: Number.NaN, right: Number.NaN });
    expect(fromNaN.left + fromNaN.right).toBe(994);
    expect(fromNaN.left).toBe(fromNaN.right);

    const fromNegative = resolveSplitWidths({ ...fit, left: -500, right: -500 });
    expect(fromNegative.left + fromNegative.right).toBe(994);
    expect(fromNegative.left).toBe(fromNegative.right);
  });

  it("falls back to the defaults when the measured container is NaN", () => {
    expect(
      resolveSplitWidths({
        ...fit,
        containerWidth: Number.NaN,
        left: Number.NaN,
        right: Number.NaN,
      }),
    ).toEqual({ left: 360, right: 360 });
  });

  it("never returns a negative pane width", () => {
    const widths = resolveSplitWidths({ ...fit, containerWidth: 0, left: 400, right: 600 });
    expect(widths).toEqual({ left: 0, right: 0 });
  });
});

describe("resolveVisibleSplitWidths", () => {
  it("leaves both panes alone when nothing is collapsed", () => {
    expect(
      resolveVisibleSplitWidths({
        ...fit,
        left: 400,
        right: 600,
        collapsed: null,
        collapsedRailWidth: 32,
      }),
    ).toEqual({ left: 398, right: 596 });
  });

  it("gives a collapsed pane a rail and the rest of the row to its peer", () => {
    expect(
      resolveVisibleSplitWidths({
        ...fit,
        left: 400,
        right: 600,
        collapsed: "left",
        collapsedRailWidth: 32,
      }),
    ).toEqual({ left: 32, right: 962 });
    expect(
      resolveVisibleSplitWidths({
        ...fit,
        left: 400,
        right: 600,
        collapsed: "right",
        collapsedRailWidth: 32,
      }),
    ).toEqual({ left: 962, right: 32 });
  });

  it("never shrinks the expanded pane below its minimum to keep a rail", () => {
    const widths = resolveVisibleSplitWidths({
      ...fit,
      left: 400,
      right: 600,
      containerWidth: 100,
      collapsed: "left",
      collapsedRailWidth: 32,
    });
    expect(widths.left + widths.right).toBe(94);
    expect(widths.right).toBeGreaterThanOrEqual(widths.left);
  });
});

describe("clampDividerPosition", () => {
  it("stops at each pane's minimum", () => {
    expect(clampDividerPosition(50, 1000, 240)).toEqual({ left: 240, right: 760 });
    expect(clampDividerPosition(2000, 1000, 240)).toEqual({ left: 760, right: 240 });
  });

  it("preserves an in-bounds divider position", () => {
    expect(clampDividerPosition(500, 1000, 240)).toEqual({ left: 500, right: 500 });
  });

  it("splits evenly when the row is too narrow for both minimums", () => {
    expect(clampDividerPosition(0, 400, 240)).toEqual({ left: 200, right: 200 });
  });
});

describe("applySplitDrag", () => {
  it("transfers pixels from the right pane to the left when dragged right", () => {
    expect(
      applySplitDrag({ left: 400, right: 600, deltaX: 50, minPaneWidth: 240, collapsed: null }),
    ).toEqual({ left: 450, right: 550 });
  });

  it("transfers pixels back when dragged left, respecting the left minimum", () => {
    expect(
      applySplitDrag({ left: 400, right: 600, deltaX: -1000, minPaneWidth: 240, collapsed: null }),
    ).toEqual({ left: 240, right: 760 });
  });

  it("is a no-op while a pane is collapsed or the delta is not finite", () => {
    const base = { left: 400, right: 600, minPaneWidth: 240 };
    expect(applySplitDrag({ ...base, deltaX: 50, collapsed: "left" })).toEqual({
      left: 400,
      right: 600,
    });
    expect(applySplitDrag({ ...base, deltaX: Number.NaN, collapsed: null })).toEqual({
      left: 400,
      right: 600,
    });
  });
});

describe("toggleSplitCollapse", () => {
  it("collapses a side, reopens it on a second press, and switches directly between sides", () => {
    expect(toggleSplitCollapse(null, "left")).toBe("left");
    expect(toggleSplitCollapse("left", "left")).toBeNull();
    expect(toggleSplitCollapse("left", "right")).toBe("right");
  });
});
