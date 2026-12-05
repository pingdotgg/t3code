import { describe, expect, it } from "vite-plus/test";
import {
  deriveLayout,
  deriveWorkspacePaneLayout,
  estimateSplitDetailViewport,
  nativeInspectorColumnWidth,
  windowHasColumnsBeforeMetrics,
} from "./layout";

describe("native workspace sizing", () => {
  it.each([
    { width: 669, height: 951, hasHinge: true, nativeWorkspace: true, overlay: true },
    { width: 669, height: 951, hasHinge: false, nativeWorkspace: true, overlay: false },
  ])(
    "overlays only a native unfolded portrait Duo sidebar: %j",
    ({ overlay, nativeWorkspace, ...size }) => {
      const nativeMetrics = {
        ...size,
        horizontalSizeClass: "regular" as const,
        verticalBarEdge: "none" as const,
        safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
        reservedRegions: [],
      };
      const layout = deriveLayout({ ...size, nativeMetrics, nativeWorkspace });
      expect(layout.variant === "medium").toBe(overlay);
      expect(layout.listPaneWidth).toBe(overlay ? 350 : size.width === 951 ? 304 : 280);
      for (const primarySidebarPreferredVisible of [true, false]) {
        expect(
          deriveWorkspacePaneLayout({
            layout,
            viewportWidth: size.width,
            primarySidebarPreferredVisible,
            auxiliaryPanePreferredVisible: false,
          }).contentPaneWidth,
        ).toBe(
          !overlay && primarySidebarPreferredVisible
            ? size.width - (layout.listPaneWidth ?? 0)
            : size.width,
        );
      }
    },
  );

  it.each([
    { width: 600, horizontalSizeClass: "regular" as const, split: true },
    { width: 599, horizontalSizeClass: "regular" as const, split: false },
    { width: 715, horizontalSizeClass: "compact" as const, split: false },
  ])("respects UIKit collapse and native column minimums: %j", ({ split, ...size }) => {
    const nativeMetrics = {
      ...size,
      height: 800,
      verticalBarEdge: "none" as const,
      safeArea: { top: 32, bottom: 20, left: 0, right: 0 },
      reservedRegions: [],
    };
    expect(
      deriveLayout({ ...nativeMetrics, nativeMetrics, nativeWorkspace: true }).usesSplitView,
    ).toBe(split);
  });
});

describe("width classes", () => {
  it.each([
    { width: 599, height: 900, variant: "compact" },
    { width: 600, height: 900, variant: "medium" },
    { width: 720, height: 900, variant: "expanded" },
    { width: 900, height: 599, variant: "compact" },
  ] as const)("classes a window without native columns by size: %j", ({ variant, ...size }) => {
    expect(deriveLayout(size).variant).toBe(variant);
  });
});

describe("deriveWorkspacePaneLayout", () => {
  it.each([
    { width: 1_194, height: 834, horizontalSafeArea: 0, fraction: 0.4, suppressed: false },
    { width: 1_032, height: 1_376, horizontalSafeArea: 0, fraction: 0.4, suppressed: true },
  ])(
    "steps the sidebar aside for the native inspector only when the page gets too narrow ($width wide)",
    ({ width, height, horizontalSafeArea, fraction, suppressed }) => {
      const layout = deriveLayout({ width, height });
      for (const primarySidebarPreferredVisible of [true, false]) {
        expect(
          deriveWorkspacePaneLayout({
            layout,
            viewportWidth: width,
            horizontalSafeArea,
            nativeWorkspace: true,
            primarySidebarPreferredVisible,
            auxiliaryPanePreferredVisible: true,
            nativeInspectorWidth: nativeInspectorColumnWidth({
              viewportWidth: width,
              horizontalSafeArea,
              fraction,
            }),
          }),
        ).toMatchObject({
          primarySidebarVisible: primarySidebarPreferredVisible && !suppressed,
          primarySidebarSuppressedByAuxiliary: primarySidebarPreferredVisible && suppressed,
          auxiliaryPaneVisible: true,
        });
      }
    },
  );
});

describe("estimateSplitDetailViewport", () => {
  it("subtracts the sidebar width for expanded split views and keeps full width otherwise", () => {
    expect(
      estimateSplitDetailViewport({
        windowWidth: 1194,
        windowHeight: 834,
        layoutVariant: "expanded",
      }),
    ).toEqual({ width: 1194 - 380, height: 834 });

    expect(
      estimateSplitDetailViewport({
        windowWidth: 1194,
        windowHeight: 834,
        layoutVariant: "expanded",
        sidebarVisible: false,
      }),
    ).toEqual({ width: 1194, height: 834 });

    expect(
      estimateSplitDetailViewport({
        windowWidth: 393,
        windowHeight: 852,
        layoutVariant: "compact",
      }),
    ).toEqual({ width: 393, height: 852 });
  });
});

describe("windowHasColumnsBeforeMetrics", () => {
  it("resolves narrow windows and full-screen expanded iPads without waiting for metrics", () => {
    expect(
      windowHasColumnsBeforeMetrics({
        isPad: false,
        window: { width: 393, height: 852 },
        screen: { width: 393, height: 852 },
      }),
    ).toBe(false);

    expect(
      windowHasColumnsBeforeMetrics({
        isPad: true,
        window: { width: 1194, height: 834 },
        screen: { width: 834, height: 1194 },
      }),
    ).toBe(true);

    expect(
      windowHasColumnsBeforeMetrics({
        isPad: false,
        window: { width: 800, height: 800 },
        screen: { width: 800, height: 800 },
      }),
    ).toBeUndefined();
  });
});
