import { describe, expect, it } from "vite-plus/test";
import type { NativeLayoutMetrics } from "../../lib/reserved-regions";
import {
  deriveBotSheetLayout,
  deriveSheetHeaderFadeMetrics,
  resolveBotFloatingTopInset,
} from "./botSheetLayout";

const duoFolded: NativeLayoutMetrics = {
  width: 466,
  height: 678,
  hasHinge: true,
  horizontalSizeClass: "compact",
  verticalBarEdge: "right",
  safeArea: { top: 0, bottom: 34, left: 0, right: 84 },
  reservedRegions: [],
};

const duoLandscape: NativeLayoutMetrics = {
  width: 951,
  height: 669,
  hasHinge: true,
  horizontalSizeClass: "regular",
  verticalBarEdge: "right",
  safeArea: { top: 0, bottom: 20, left: 0, right: 84 },
  reservedRegions: [],
};

const duoPortrait: NativeLayoutMetrics = {
  width: 669,
  height: 951,
  hasHinge: true,
  horizontalSizeClass: "regular",
  verticalBarEdge: "none",
  safeArea: { top: 82, bottom: 34, left: 0, right: 0 },
  reservedRegions: [{ kind: "occlusion", x: 535, y: 0, width: 134, height: 82 }],
};

describe("deriveBotSheetLayout", () => {
  it("uses the native 84pt vertical rail with an overlay drawer on folded iPhone Duo", () => {
    const layout = deriveBotSheetLayout({
      width: 466,
      height: 678,
      deviceType: "duo-folded",
      nativeMetrics: duoFolded,
      windowHinge: null,
      safeAreaTop: 0,
      safeAreaLeft: 0,
      safeAreaRight: 84,
    });
    expect(layout).toMatchObject({
      mode: "vertical-rail-compact",
      railEdge: "right",
      railWidth: 84,
      usesNativeVerticalBar: true,
      fullScreenSheet: true,
      dockedWorkPanel: false,
      chatPaneWidth: 382,
      workPaneWidth: 346,
      overlayRailInset: 84,
    });
  });

  it("docks the work panel beside chat with the native 84pt rail on landscape iPhone Duo", () => {
    const layout = deriveBotSheetLayout({
      width: 951,
      height: 669,
      deviceType: "duo-unfolded",
      nativeMetrics: duoLandscape,
      windowHinge: null,
      safeAreaTop: 0,
      safeAreaLeft: 0,
      safeAreaRight: 84,
    });
    expect(layout).toMatchObject({
      mode: "vertical-rail-docked",
      railEdge: "right",
      railWidth: 84,
      usesNativeVerticalBar: true,
      fullScreenSheet: true,
      dockedWorkPanel: true,
      chatPaneWidth: 477,
      workPaneWidth: 390,
      chatPaneWidthCollapsed: 867,
      hingeGap: 0,
    });
  });

  it("switches to a horizontal bar and 350pt overlay drawer on portrait unfolded iPhone Duo", () => {
    const layout = deriveBotSheetLayout({
      width: 669,
      height: 951,
      deviceType: "duo-unfolded",
      nativeMetrics: duoPortrait,
      windowHinge: null,
      safeAreaTop: 82,
      safeAreaLeft: 0,
      safeAreaRight: 0,
    });
    expect(layout).toMatchObject({
      mode: "horizontal-bar-overlay",
      railEdge: null,
      railWidth: 0,
      usesNativeVerticalBar: false,
      fullScreenSheet: true,
      dockedWorkPanel: false,
      workPaneWidth: 350,
      chatPaneWidth: 669,
      overlayRailInset: 0,
    });
  });

  it("aligns the docked split to a book-mode hinge on iOS and Android foldables", () => {
    const duoBook = deriveBotSheetLayout({
      width: 951,
      height: 669,
      deviceType: "duo-unfolded",
      nativeMetrics: {
        ...duoLandscape,
        reservedRegions: [{ kind: "division", x: 452, y: 0, width: 32, height: 669 }],
      },
      windowHinge: null,
      safeAreaTop: 0,
      safeAreaLeft: 0,
      safeAreaRight: 84,
    });
    expect(duoBook).toMatchObject({
      mode: "vertical-rail-docked",
      chatPaneWidth: 452,
      hingeGap: 32,
      workPaneWidth: 383,
    });

    const androidFoldLandscape = deriveBotSheetLayout({
      width: 841,
      height: 674,
      deviceType: "phone",
      nativeMetrics: null,
      windowHinge: { x: 416, width: 12 },
      safeAreaTop: 28,
      safeAreaLeft: 0,
      safeAreaRight: 0,
    });
    expect(androidFoldLandscape).toMatchObject({
      mode: "vertical-rail-docked",
      railEdge: "right",
      railWidth: 72,
      usesNativeVerticalBar: false,
      dockedWorkPanel: true,
      chatPaneWidth: 416,
      hingeGap: 12,
      workPaneWidth: 341,
      chatPaneWidthCollapsed: 769,
    });
  });

  it("adapts Android foldables across folded, portrait unfolded, and landscape unfolded", () => {
    const folded = deriveBotSheetLayout({
      width: 337,
      height: 841,
      deviceType: "phone",
      nativeMetrics: null,
      windowHinge: null,
      safeAreaTop: 28,
      safeAreaLeft: 0,
      safeAreaRight: 0,
    });
    expect(folded).toMatchObject({
      mode: "phone-sheet",
      railEdge: null,
      dockedWorkPanel: false,
      fullScreenSheet: false,
      workPaneWidth: 281,
    });

    const unfoldedPortrait = deriveBotSheetLayout({
      width: 674,
      height: 841,
      deviceType: "phone",
      nativeMetrics: null,
      windowHinge: null,
      safeAreaTop: 28,
      safeAreaLeft: 0,
      safeAreaRight: 0,
    });
    expect(unfoldedPortrait).toMatchObject({
      mode: "horizontal-bar-overlay",
      railEdge: null,
      dockedWorkPanel: false,
      fullScreenSheet: true,
      workPaneWidth: 350,
    });

    const fold8Cover = deriveBotSheetLayout({
      width: 475,
      height: 751,
      deviceType: "phone",
      nativeMetrics: null,
      windowHinge: null,
      safeAreaTop: 40,
      safeAreaLeft: 0,
      safeAreaRight: 0,
    });
    expect(fold8Cover).toMatchObject({
      mode: "vertical-rail-compact",
      railEdge: "right",
      railWidth: 72,
      usesNativeVerticalBar: false,
      railTopInset: 52,
      dockedWorkPanel: false,
      fullScreenSheet: true,
      workPaneWidth: 350,
      chatPaneWidth: 403,
      overlayRailInset: 72,
    });

    const fold8Landscape = deriveBotSheetLayout({
      width: 933,
      height: 704,
      deviceType: "phone",
      nativeMetrics: null,
      windowHinge: null,
      safeAreaTop: 28,
      safeAreaLeft: 0,
      safeAreaRight: 0,
    });
    expect(fold8Landscape).toMatchObject({
      mode: "vertical-rail-docked",
      railEdge: "right",
      railWidth: 72,
      usesNativeVerticalBar: false,
      dockedWorkPanel: true,
      chatPaneWidth: 474,
      workPaneWidth: 387,
      chatPaneWidthCollapsed: 861,
    });

    const fold8Portrait = deriveBotSheetLayout({
      width: 704,
      height: 933,
      deviceType: "phone",
      nativeMetrics: null,
      windowHinge: null,
      safeAreaTop: 28,
      safeAreaLeft: 0,
      safeAreaRight: 0,
    });
    expect(fold8Portrait).toMatchObject({
      mode: "horizontal-bar-overlay",
      railEdge: null,
      dockedWorkPanel: false,
      fullScreenSheet: true,
      workPaneWidth: 350,
      chatPaneWidth: 704,
    });
  });

  it("keeps ordinary phones out of docked mode even in landscape", () => {
    const phonePortrait = deriveBotSheetLayout({
      width: 393,
      height: 852,
      deviceType: "phone",
      nativeMetrics: null,
      windowHinge: null,
      safeAreaTop: 59,
      safeAreaLeft: 0,
      safeAreaRight: 0,
    });
    expect(phonePortrait).toMatchObject({
      mode: "phone-sheet",
      fullScreenSheet: false,
      dockedWorkPanel: false,
    });

    const largePhonePortrait = deriveBotSheetLayout({
      width: 440,
      height: 956,
      deviceType: "phone",
      nativeMetrics: null,
      windowHinge: null,
      safeAreaTop: 62,
      safeAreaLeft: 0,
      safeAreaRight: 0,
    });
    expect(largePhonePortrait).toMatchObject({
      mode: "phone-sheet",
      fullScreenSheet: false,
      dockedWorkPanel: false,
      railEdge: null,
    });

    const phoneLandscape = deriveBotSheetLayout({
      width: 852,
      height: 393,
      deviceType: "phone",
      nativeMetrics: null,
      windowHinge: null,
      safeAreaTop: 0,
      safeAreaLeft: 59,
      safeAreaRight: 59,
    });
    expect(phoneLandscape).toMatchObject({
      mode: "phone-sheet",
      fullScreenSheet: true,
      dockedWorkPanel: false,
      railEdge: null,
    });
  });

  it("respects a left-edge vertical bar and clears status occlusions", () => {
    const layout = deriveBotSheetLayout({
      width: 466,
      height: 678,
      deviceType: "duo-folded",
      nativeMetrics: {
        ...duoFolded,
        verticalBarEdge: "left",
        safeArea: { top: 0, bottom: 34, left: 84, right: 0 },
        reservedRegions: [{ kind: "occlusion", x: 0, y: 0, width: 84, height: 132 }],
      },
      windowHinge: null,
      safeAreaTop: 0,
      safeAreaLeft: 84,
      safeAreaRight: 0,
    });
    expect(layout).toMatchObject({
      mode: "vertical-rail-compact",
      railEdge: "left",
      railWidth: 84,
      railTopInset: 140,
      overlayRailInset: 84,
    });
  });

  it("derives floating header top inset and fade stops from the measured header height", () => {
    expect(
      resolveBotFloatingTopInset({
        estimatedTopInset: 68,
        measuredHeaderHeight: null,
      }),
    ).toBe(68);

    expect(
      resolveBotFloatingTopInset({
        estimatedTopInset: 68,
        measuredHeaderHeight: 54.1,
      }),
    ).toBe(63);

    expect(
      resolveBotFloatingTopInset({
        estimatedTopInset: 68,
        measuredHeaderHeight: 74,
      }),
    ).toBe(82);

    expect(
      deriveSheetHeaderFadeMetrics({
        headerHeight: 90,
        topInset: 98,
      }),
    ).toEqual({
      totalHeight: 118,
      solidStopPercent: 76,
    });
  });
});
