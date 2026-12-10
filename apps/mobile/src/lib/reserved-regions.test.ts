import { describe, expect, it } from "vite-plus/test";
import {
  deriveBottomControlInsets,
  deriveContentSideInsets,
  deriveSharedTopBand,
  deriveWindowControlsBarInset,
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

describe("a browser bar clearing iPadOS window controls", () => {
  const windowedPad: NativeLayoutMetrics = {
    width: 993,
    height: 877,
    hasHinge: false,
    horizontalSizeClass: "regular",
    verticalBarEdge: "none",
    safeArea: { top: 10, bottom: 10, left: 0, right: 0 },
    reservedRegions: [],
    windowControls: { top: 53, left: 66, right: 0 },
  };

  it.each([
    [
      "regular-width iPad window shifts horizontally",
      windowedPad,
      { top: null, left: 66, right: 0 },
    ],
    [
      "compact-width iPad window drops below the traffic lights",
      { ...windowedPad, width: 375, horizontalSizeClass: "compact" as const },
      { top: 53, left: 0, right: 0 },
    ],
    [
      "full-screen iPad or iPhone without windowControls",
      { ...windowedPad, windowControls: undefined },
      null,
    ],
  ])("%s", (_, metrics, expected) => {
    expect(deriveWindowControlsBarInset(metrics)).toEqual(expected);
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
