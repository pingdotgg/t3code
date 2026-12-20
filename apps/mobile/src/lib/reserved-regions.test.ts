import { describe, expect, it } from "vite-plus/test";
import {
  deriveBottomControlInsets,
  deriveContentSideInsets,
  deriveSharedTopBand,
  verticalBarLayout,
  type NativeLayoutMetrics,
} from "./reserved-regions";
import { deriveLayout, deriveWorkspacePaneLayout } from "./layout";

const innerDisplay: NativeLayoutMetrics = {
  width: 960,
  height: 560,
  horizontalSizeClass: "regular",
  verticalBarEdge: "right",
  safeArea: { top: 0, bottom: 20, left: 8, right: 72 },
  reservedRegions: [],
};

describe("bottom controls around reserved regions", () => {
  it("keeps the editor entirely on one side of a book fold", () => {
    const insets = deriveBottomControlInsets({
      ...innerDisplay,
      reservedRegions: [{ kind: "division", x: 456, y: 0, width: 48, height: 560 }],
    });
    expect(insets).toEqual({ left: 8, right: 504, bottom: 0 });
    expect(innerDisplay.width - insets.left - insets.right).toBeGreaterThan(320);
  });
});

describe("content side insets around reserved regions", () => {
  it("keeps transcript text on the wider side of a book fold", () => {
    expect(
      deriveContentSideInsets({
        ...innerDisplay,
        reservedRegions: [{ kind: "division", x: 456, y: 0, width: 48, height: 560 }],
      }),
    ).toEqual({ left: 8, right: 504 });
    expect(
      deriveContentSideInsets({
        ...innerDisplay,
        width: 800,
        reservedRegions: [{ kind: "division", x: 240, y: 0, width: 40, height: 560 }],
      }),
    ).toEqual({ left: 280, right: 72 });
  });
});

describe("a bar sharing the top band with the system status", () => {
  // The folded Duo with horizontal bars: its status block sits at the right of a tall top band.
  const foldedDuo: NativeLayoutMetrics = {
    width: 466,
    height: 678,
    hasHinge: true,
    horizontalSizeClass: "compact",
    verticalBarEdge: "none",
    safeArea: { top: 82, bottom: 34, left: 0, right: 0 },
    reservedRegions: [
      { kind: "occlusion", x: 399.67, y: 29.33, width: 37, height: 37 },
      { kind: "occlusion", x: 266, y: 0, width: 200, height: 82 },
    ],
  };

  it.each([
    ["status block on the right", foldedDuo, { height: 82, left: 0, right: 200 }],
    ["no status block (a notch or island)", { ...foldedDuo, reservedRegions: [] }, null],
    ["the same status block on a device without a hinge", { ...foldedDuo, hasHinge: false }, null],
  ])("%s", (_, metrics, expected) => {
    expect(deriveSharedTopBand(metrics)).toEqual(expected);
  });
});

describe("Duo workspace sizing", () => {
  it("shows both columns on the unfolded inner display in portrait", () => {
    // Reported by the iOS 27.1 Duo simulator: no side bar or fold, only the hinge.
    const portrait: NativeLayoutMetrics = {
      width: 669,
      height: 951,
      hasHinge: true,
      horizontalSizeClass: "regular",
      verticalBarEdge: "none",
      safeArea: { top: 82, bottom: 34, left: 0, right: 0 },
      reservedRegions: [{ kind: "occlusion", x: 535, y: 0, width: 134, height: 82 }],
    };
    expect(deriveLayout({ ...portrait, nativeMetrics: portrait }).usesSplitView).toBe(true);
    const withoutHinge = { ...portrait, hasHinge: false };
    expect(deriveLayout({ ...withoutHinge, nativeMetrics: withoutHinge }).usesSplitView).toBe(
      false,
    );
  });

  it("aligns the panes to the book fold and accounts for the reserved gap", () => {
    const metrics = {
      ...innerDisplay,
      reservedRegions: [{ kind: "division" as const, x: 456, y: 0, width: 48, height: 560 }],
    };
    const layout = deriveLayout({ ...metrics, nativeMetrics: metrics });
    expect(layout.listPaneWidth).toBe(456);
    expect(layout.listPaneGap).toBe(48);
    const panes = deriveWorkspacePaneLayout({
      layout,
      viewportWidth: 960,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: false,
    });
    expect(panes.contentPaneWidth).toBe(456);
    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 960,
        primarySidebarPreferredVisible: false,
        auxiliaryPanePreferredVisible: false,
      }).contentPaneWidth,
    ).toBe(960);
  });
});

describe("vertical bar room", () => {
  // The folded Duo as it reports itself: the status block tops the bar, four tabs end it.
  const folded: NativeLayoutMetrics = {
    width: 466,
    height: 678,
    hasHinge: true,
    horizontalSizeClass: "compact",
    verticalBarEdge: "right",
    safeArea: { top: 0, bottom: 34, left: 0, right: 84 },
    bottomBarInset: 24,
    reservedRegions: [
      { kind: "occlusion", x: 399.67, y: 29.33, width: 37, height: 37 },
      { kind: "occlusion", x: 382, y: 0, width: 84, height: 170 },
    ],
  };

  it("fits the four buttons the simulator draws clear of the tabs", () => {
    expect(verticalBarLayout(folded, 1, 4)?.slots).toBe(4);
    expect(verticalBarLayout(folded, 1, 5)?.slots).toBe(3);
  });

  it("loses room to a Live Activity growing the status block", () => {
    const live = {
      ...folded,
      reservedRegions: [{ kind: "occlusion" as const, x: 382, y: 0, width: 84, height: 250 }],
    };
    expect(verticalBarLayout(live, 1, 4)).toEqual({
      slots: 2,
      compact: { top: 303, edge: "right", inset: 84 },
    });
  });

  it("has no answer without a vertical bar", () => {
    expect(verticalBarLayout({ ...folded, verticalBarEdge: "none" }, 1, 4)).toBeNull();
  });
});
