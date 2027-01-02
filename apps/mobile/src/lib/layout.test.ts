import { describe, expect, it } from "vite-plus/test";

import {
  deriveFileInspectorPaneLayout,
  deriveLayout,
  deriveWorkspacePaneLayout,
  nativeInspectorColumnWidth,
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

describe("deriveFileInspectorPaneLayout on Android", () => {
  it("clamps a 680dp split window with a 72dp rail to preserve the 280dp main minimum", () => {
    const layout = deriveLayout({ width: 680, height: 800 });
    const androidWindow = { width: 680, leadingWidth: 72, hinge: null };

    expect(deriveFileInspectorPaneLayout({ layout, viewportWidth: 608, androidWindow })).toEqual({
      supported: true,
      width: 328,
    });
    expect(
      deriveFileInspectorPaneLayout({
        layout,
        viewportWidth: 608,
        preferredWidth: 360,
        androidWindow,
      }),
    ).toEqual({ supported: true, width: 328 });
    expect(
      deriveFileInspectorPaneLayout({
        layout,
        viewportWidth: 608,
        preferredWidth: 320,
        androidWindow,
      }),
    ).toEqual({ supported: true, width: 320 });
    expect(
      deriveFileInspectorPaneLayout({
        layout,
        viewportWidth: 608,
        preferredWidth: 400,
        androidWindow,
      }),
    ).toEqual({ supported: true, width: 328 });
  });

  it("preserves narrow fallback, midpoint reach, fixed hinge gaps, and iOS sizing", () => {
    const narrowLayout = deriveLayout({ width: 660, height: 800 });
    expect(
      deriveFileInspectorPaneLayout({
        layout: narrowLayout,
        viewportWidth: 588,
        androidWindow: { width: 660, leadingWidth: 72, hinge: null },
      }),
    ).toEqual({ supported: false, width: null });

    const foldLayout = deriveLayout({ width: 744, height: 800 });
    expect(
      deriveFileInspectorPaneLayout({
        layout: foldLayout,
        viewportWidth: 672,
        androidWindow: { width: 744, leadingWidth: 72, hinge: null },
      }),
    ).toEqual({ supported: true, width: 372 });

    const hingeLayout = deriveLayout({ width: 840, height: 800 });
    expect(
      deriveFileInspectorPaneLayout({
        layout: hingeLayout,
        viewportWidth: 768,
        preferredWidth: 320,
        androidWindow: { width: 840, leadingWidth: 72, hinge: { x: 410, width: 20 } },
      }),
    ).toEqual({ supported: true, width: 410, gap: 20 });

    const iosLayout = deriveLayout({ width: 680, height: 800 });
    expect(deriveFileInspectorPaneLayout({ layout: iosLayout, viewportWidth: 680 })).toEqual({
      supported: false,
      width: null,
    });
  });
});
