import { describe, expect, it } from "vite-plus/test";

import {
  ANDROID_WORKSPACE_CONTENT_END_GAP,
  alignListPaneToHinge,
  constrainAuxiliaryPaneWidth,
  deriveFileInspectorPaneLayout,
  deriveLayout,
  deriveThreadArrangementSizing,
  deriveThreadWorkLogSizing,
  deriveWorkspacePaneLayout,
  nativeInspectorColumnWidth,
  isPrimarySidebarPinned,
  WORKSPACE_PEEK_WIDTH,
  type VerticalHinge,
  type WorkspaceCarouselFocus,
} from "./layout";

describe("thread arrangement text sizing", () => {
  it("fits two title lines and section labels with combined app and system text scaling", () => {
    const sizing = deriveThreadArrangementSizing({ baseFontSize: 22, fontScale: 1.3 });
    expect(sizing.rowHeight).toBeGreaterThanOrEqual(2 * 32 * 1.3 + 10);
    expect(sizing.headerHeight).toBeGreaterThanOrEqual(26 * 1.3 + 24);
    expect(deriveThreadArrangementSizing({ baseFontSize: 16, fontScale: 1 })).toEqual({
      rowHeight: 56,
      headerHeight: 48,
    });
  });
});

describe("thread work-log text sizing", () => {
  it.each([
    { baseFontSize: 16, fontScale: 1.25, estimatedRowHeight: 28 },
    { baseFontSize: 22, fontScale: 2, estimatedRowHeight: 52 },
  ])(
    "measures accessibility text instead of locking it to the estimate: %j",
    ({ estimatedRowHeight, ...settings }) => {
      expect(deriveThreadWorkLogSizing(settings)).toMatchObject({
        estimatedRowHeight,
        fixedRowHeight: undefined,
      });
    },
  );

  it("invalidates native text measurements even when the minimum row height is unchanged", () => {
    const original = deriveThreadWorkLogSizing({ baseFontSize: 16, fontScale: 1 });
    for (const settings of [
      { baseFontSize: 16, fontScale: 1.1 },
      { baseFontSize: 17, fontScale: 1 },
    ]) {
      const resized = deriveThreadWorkLogSizing(settings);
      expect(resized.estimatedRowHeight).toBe(original.estimatedRowHeight);
      expect(resized.textSizeKey).not.toBe(original.textSizeKey);
    }
  });
});

describe("native workspace sizing", () => {
  it.each([
    { width: 669, height: 951, hasHinge: true, nativeWorkspace: true, overlay: true },
    { width: 951, height: 669, hasHinge: true, nativeWorkspace: true, overlay: false },
    { width: 669, height: 951, hasHinge: false, nativeWorkspace: true, overlay: false },
    { width: 669, height: 951, hasHinge: true, nativeWorkspace: false, overlay: false },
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

  it("keeps the detail mounted in a narrow iPad window while UIKit still has two columns", () => {
    const nativeMetrics = {
      width: 715,
      height: 1013.5,
      hasHinge: false,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 32, bottom: 20, left: 0, right: 0 },
      reservedRegions: [],
    };
    expect(deriveLayout({ ...nativeMetrics, nativeMetrics, nativeWorkspace: true })).toMatchObject({
      usesSplitView: true,
      listPaneWidth: 280,
    });
  });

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
    { width: 719, height: 900, variant: "medium" },
    { width: 720, height: 900, variant: "expanded" },
    { width: 900, height: 599, variant: "compact" },
  ] as const)("classes a window without native columns by size: %j", ({ variant, ...size }) => {
    expect(deriveLayout(size).variant).toBe(variant);
  });
});

describe("isPrimarySidebarPinned", () => {
  // regression: #20406 sidebar toggle works on iPad and iPhone Duo
  it("keeps compact native roots pinned so search cannot hide the sidebar for a later split", () => {
    expect(
      isPrimarySidebarPinned({ pathname: "/", nativeWorkspace: true, usesSplitView: false }),
    ).toBe(true);
  });
});

describe("deriveWorkspacePaneLayout", () => {
  it.each([
    { width: 1_194, height: 834, horizontalSafeArea: 0, fraction: 0.4, suppressed: false },
    { width: 1_032, height: 1_376, horizontalSafeArea: 0, fraction: 0.4, suppressed: true },
    // The unfolded Duo's system bar leaves no room for the sidebar beside even the narrowest inspector.
    { width: 951, height: 669, horizontalSafeArea: 76, fraction: 0, suppressed: true },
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

  it.each([
    { viewportWidth: 1_376, horizontalSafeArea: 0 },
    { viewportWidth: 951, horizontalSafeArea: 76 },
  ])(
    "never widens the native inspector past the page's minimum ($viewportWidth wide)",
    ({ viewportWidth, horizontalSafeArea }) => {
      const width = nativeInspectorColumnWidth({ viewportWidth, horizontalSafeArea, fraction: 1 });
      expect(viewportWidth - horizontalSafeArea - width).toBeGreaterThanOrEqual(320);
    },
  );

  it("resizes the tablet inspector inside its pair while keeping room for the page", () => {
    const width = 1_210;
    const layout = deriveLayout({ width, height: 800 });
    const panes = (auxiliaryPaneWidthFraction: number | null) =>
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: width,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
        auxiliaryPaneWidthFraction,
        contentEndGap: ANDROID_WORKSPACE_CONTENT_END_GAP,
      });

    expect(panes(null)).toMatchObject({
      auxiliaryPaneWidth: 332,
      primarySidebarVisible: true,
    });
    expect(panes(1)).toMatchObject({
      carousel: "none",
      auxiliaryPaneWidth: 506,
      primarySidebarVisible: true,
    });
  });

  it("keeps an explicitly hidden thread sidebar hidden when the file inspector is visible", () => {
    const layout = deriveLayout({ width: 1_024, height: 1_366 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_024,
        primarySidebarPreferredVisible: false,
        auxiliaryPanePreferredVisible: true,
      }),
    ).toMatchObject({
      primarySidebarVisible: false,
      primarySidebarSuppressedByAuxiliary: false,
      auxiliaryPaneVisible: true,
    });
  });
});

describe("alignListPaneToHinge", () => {
  const layout = deriveLayout({ width: 852, height: 880 });

  it("aligns the list pane to a book-posture seamless fold crease", () => {
    const foldLayout = deriveLayout({ width: 884, height: 840 });
    expect(
      alignListPaneToHinge({
        layout: foldLayout,
        hinge: { x: 442, width: 0 },
        viewportWidth: 884,
        leadingWidth: 72,
      }),
    ).toMatchObject({ listPaneWidth: 370, listPaneGap: 0 });
  });

  it("keeps the default split when either side of the hinge would be too narrow", () => {
    const narrowList = {
      layout,
      hinge: { x: 300, width: 0 },
      viewportWidth: 852,
      leadingWidth: 96,
    };
    const narrowDetail = {
      layout,
      hinge: { x: 600, width: 0 },
      viewportWidth: 852,
      leadingWidth: 0,
    };
    expect(alignListPaneToHinge(narrowList)).toBe(layout);
    expect(alignListPaneToHinge(narrowDetail)).toBe(layout);
  });
});

describe("foldable inspector carousel", () => {
  const RAIL = 72;
  // Each window as the Android shell lays it out: the rail keeps its own width beside the panes.
  const panesFor = (input: {
    readonly width: number;
    readonly height?: number;
    readonly rail?: number;
    readonly sidebar?: boolean;
    readonly inspector?: boolean;
    readonly focus?: WorkspaceCarouselFocus;
    readonly hinge?: VerticalHinge | null;
    readonly fraction?: number | null;
    readonly contentEndGap?: number;
  }) => {
    const rail = input.rail ?? RAIL;
    const layout = alignListPaneToHinge({
      layout: deriveLayout({ width: input.width, height: input.height ?? 840 }),
      hinge: input.hinge ?? null,
      viewportWidth: input.width,
      leadingWidth: rail,
      contentEndGap: input.contentEndGap,
    });
    const viewportWidth = input.width - rail;
    return {
      layout,
      viewportWidth,
      panes: deriveWorkspacePaneLayout({
        layout,
        viewportWidth,
        primarySidebarPreferredVisible: input.sidebar ?? true,
        auxiliaryPanePreferredVisible: input.inspector ?? true,
        auxiliaryPaneWidthFraction: input.fraction,
        contentEndGap: input.contentEndGap,
        hinge: input.hinge,
        leadingWidth: rail,
        carouselFocus: input.focus,
      }),
    };
  };
  const pageWidth = (panes: ReturnType<typeof panesFor>["panes"]) =>
    panes.contentPaneWidth - panes.auxiliaryPaneRevealedWidth - panes.auxiliaryPaneGap;

  it.each([
    { device: "Galaxy Z Fold portrait", width: 704, rail: RAIL, inspector: 304 },
    { device: "Galaxy Z Fold portrait, floating tabs", width: 704, rail: 0, inspector: 340 },
    { device: "Galaxy Z Fold landscape", width: 932, rail: RAIL, inspector: 418 },
    { device: "Pixel Fold portrait", width: 680, rail: RAIL, inspector: 292 },
    { device: "Pixel Fold landscape", width: 744, rail: RAIL, inspector: 324 },
  ])(
    "splits the $device between the page and the inspector after the sidebar's peek",
    ({ width, rail, inspector }) => {
      const { panes } = panesFor({ width, rail });
      expect(panes).toMatchObject({
        carousel: "inspector",
        supportsAuxiliaryPane: true,
        auxiliaryPaneVisible: true,
        auxiliaryPaneWidth: inspector,
        auxiliaryPaneRevealedWidth: inspector,
        primarySidebarVisible: false,
        primarySidebarRevealedWidth: WORKSPACE_PEEK_WIDTH,
        primarySidebarSuppressedByAuxiliary: true,
      });
      expect(Math.abs(pageWidth(panes) - inspector)).toBeLessThanOrEqual(1);
      expect(pageWidth(panes)).toBeGreaterThanOrEqual(260);
    },
  );

  it.each([
    { width: 701, pairWidth: 677, maxWidth: 413 },
    { width: 841, pairWidth: 817, maxWidth: 553 },
    { width: 932, pairWidth: 908, maxWidth: 644 },
  ])("drags both ways on a seamless $width dp fold", ({ width, pairWidth, maxWidth }) => {
    const options = {
      width,
      rail: 0,
      contentEndGap: ANDROID_WORKSPACE_CONTENT_END_GAP,
      hinge: { x: width / 2, width: 0 },
    };
    const { panes } = panesFor(options);
    const resize = panes.auxiliaryPaneResize;
    expect(resize).toEqual({ pairWidth, minWidth: 260, maxWidth });
    if (!resize) throw new Error("Expected a resizable inspector");

    const startWidth = panes.auxiliaryPaneWidth ?? 0;
    expect(startWidth).toBe(Math.round(pairWidth / 2));
    expect(constrainAuxiliaryPaneWidth(startWidth + 40, resize)).toBe(startWidth + 40);
    expect(constrainAuxiliaryPaneWidth(startWidth - 40, resize)).toBe(startWidth - 40);
    expect(constrainAuxiliaryPaneWidth(startWidth + pairWidth, resize)).toBe(maxWidth);
    expect(constrainAuxiliaryPaneWidth(startWidth - pairWidth, resize)).toBe(260);

    const widest = panesFor({ ...options, fraction: maxWidth / pairWidth }).panes;
    expect(widest.auxiliaryPaneRevealedWidth).toBe(maxWidth);
    expect(pageWidth(widest) - ANDROID_WORKSPACE_CONTENT_END_GAP).toBe(260);
    const narrowest = panesFor({ ...options, fraction: 260 / pairWidth }).panes;
    expect(narrowest.auxiliaryPaneRevealedWidth).toBe(260);
    expect(pageWidth(narrowest) - ANDROID_WORKSPACE_CONTENT_END_GAP).toBe(pairWidth - 264);
  });

  it("restores the dragged fraction across rotation without resizing the sidebar pair", () => {
    const settings = { rail: 0, contentEndGap: ANDROID_WORKSPACE_CONTENT_END_GAP };
    const fraction = 630 / (932 - WORKSPACE_PEEK_WIDTH);
    const landscape = panesFor({ ...settings, width: 932, fraction });
    const portrait = panesFor({ ...settings, width: 701, fraction });
    expect(landscape.panes.auxiliaryPaneRevealedWidth).toBe(630);
    expect(portrait.panes.auxiliaryPaneRevealedWidth).toBe(413);

    for (const width of [701, 841, 932, 1_100]) {
      const { layout, viewportWidth, panes } = panesFor({
        ...settings,
        width,
        fraction,
        focus: "sidebar",
      });
      expect(panes).toMatchObject({
        carousel: "sidebar",
        primarySidebarRevealedWidth: layout.listPaneWidth,
        auxiliaryPaneRevealedWidth: WORKSPACE_PEEK_WIDTH,
        auxiliaryPaneResize: null,
      });
      expect(pageWidth(panes)).toBe(
        viewportWidth - (layout.listPaneWidth ?? 0) - WORKSPACE_PEEK_WIDTH,
      );
      expect(
        panesFor({ ...settings, width, fraction, focus: "inspector" }).panes
          .auxiliaryPaneRevealedWidth,
      ).toBe(panes.auxiliaryPaneWidth);
    }
    expect(panesFor({ ...settings, width: 932, fraction }).panes.auxiliaryPaneRevealedWidth).toBe(
      630,
    );
  });

  it.each([
    { width: 704, rail: RAIL },
    { width: 932, rail: RAIL },
    { width: 680, rail: RAIL },
  ])(
    "slides to the sidebar with the inspector still open behind its peek ($width wide)",
    ({ width, rail }) => {
      const { layout, viewportWidth, panes } = panesFor({ width, rail, focus: "sidebar" });
      const sidebarWidth = layout.listPaneWidth ?? 0;
      expect(panes).toMatchObject({
        carousel: "sidebar",
        primarySidebarVisible: true,
        primarySidebarRevealedWidth: sidebarWidth,
        auxiliaryPaneVisible: true,
        auxiliaryPaneRevealedWidth: WORKSPACE_PEEK_WIDTH,
        auxiliaryPaneGap: 0,
      });
      expect(pageWidth(panes)).toBe(viewportWidth - sidebarWidth - WORKSPACE_PEEK_WIDTH);
    },
  );

  it("shows the sidebar's peek even over a maximized page, whose preference the inspector keeps", () => {
    const { panes } = panesFor({ width: 932, sidebar: false });
    expect(panes).toMatchObject({
      carousel: "inspector",
      primarySidebarRevealedWidth: WORKSPACE_PEEK_WIDTH,
      primarySidebarSuppressedByAuxiliary: false,
      primarySidebarWhenExpanded: false,
    });
    expect(panesFor({ width: 932, sidebar: false, focus: "sidebar" }).panes).toMatchObject({
      carousel: "sidebar",
      primarySidebarVisible: true,
    });
  });

  it("puts a medium window's floating sidebar into the strip while the inspector is open", () => {
    const { layout, viewportWidth, panes } = panesFor({ width: 704, focus: "sidebar" });
    expect(layout.variant).toBe("medium");
    expect(panes.contentPaneWidth).toBe(viewportWidth - (layout.listPaneWidth ?? 0));
  });

  it.each([
    { focus: "inspector" as const, sidebar: true },
    { focus: "sidebar" as const, sidebar: false },
  ])(
    "restores the sidebar it had once the inspector closes (from the $focus end)",
    ({ focus, sidebar }) => {
      const { layout, viewportWidth, panes } = panesFor({
        width: 932,
        sidebar,
        inspector: false,
        focus,
      });
      expect(panes).toMatchObject({
        carousel: "none",
        auxiliaryPaneVisible: false,
        auxiliaryPaneRevealedWidth: 0,
        primarySidebarVisible: sidebar,
        primarySidebarRevealedWidth: sidebar ? (layout.listPaneWidth ?? 0) : 0,
      });
      expect(panes.contentPaneWidth).toBe(
        viewportWidth - (sidebar ? (layout.listPaneWidth ?? 0) : 0),
      );
    },
  );

  it.each([
    { device: "Pixel Tablet landscape", width: 1_280, height: 800, rail: RAIL },
    { device: "iPad landscape without native columns", width: 1_194, height: 834, rail: 0 },
  ])("keeps all three columns on a $device", ({ width, height, rail }) => {
    const { layout, viewportWidth, panes } = panesFor({ width, height, rail });
    const inspector = Math.round((viewportWidth - (layout.listPaneWidth ?? 0)) * 0.4);
    expect(panes).toMatchObject({
      carousel: "none",
      primarySidebarVisible: true,
      primarySidebarRevealedWidth: layout.listPaneWidth,
      auxiliaryPaneRevealedWidth: inspector,
    });
    expect(pageWidth(panes)).toBeGreaterThanOrEqual(320);
    // Focus only matters while the columns crowd each other.
    expect(panesFor({ width, height, rail, focus: "sidebar" }).panes).toEqual(panes);
  });

  it.each([
    { device: "phone", width: 412, height: 915 },
    { device: "Galaxy Z Fold cover display", width: 599, height: 900 },
    { device: "short landscape window", width: 900, height: 599 },
  ])("keeps the inspector a sheet on a $device", ({ width, height }) => {
    const layout = deriveLayout({ width, height });
    expect(layout.usesSplitView).toBe(false);
    expect(deriveFileInspectorPaneLayout({ layout, viewportWidth: width })).toEqual({
      supported: false,
      width: null,
      hingeGap: 0,
    });
    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: width,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
      }),
    ).toMatchObject({ carousel: "none", auxiliaryPaneVisible: false, contentPaneWidth: width });
  });

  it("keeps UIKit's inspector threshold for native columns", () => {
    const nativeMetrics = {
      width: 744,
      height: 1_133,
      hasHinge: false,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
      reservedRegions: [],
    };
    const layout = deriveLayout({ ...nativeMetrics, nativeMetrics, nativeWorkspace: true });
    expect(
      deriveFileInspectorPaneLayout({ layout, viewportWidth: 744, nativeWorkspace: true }),
    ).toMatchObject({ supported: false });
    expect(deriveFileInspectorPaneLayout({ layout, viewportWidth: 744 })).toMatchObject({
      supported: true,
      width: 360,
    });
    expect(
      deriveWorkspacePaneLayout({
        layout: deriveLayout({ width: 1_032, height: 1_376 }),
        viewportWidth: 1_032,
        nativeWorkspace: true,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
        nativeInspectorWidth: 413,
        carouselFocus: "sidebar",
      }),
    ).toMatchObject({ carousel: "none", primarySidebarVisible: false });
  });

  describe("hinges", () => {
    const hinge = { x: 340, width: 24 };

    it("starts the inspector after a hinge gap and keeps it from being resized across it", () => {
      const { panes } = panesFor({ width: 704, rail: 0, hinge, fraction: 0.85 });
      expect(panes).toMatchObject({
        carousel: "inspector",
        auxiliaryPaneWidth: 340,
        auxiliaryPaneGap: 24,
        auxiliaryPaneResize: null,
      });
      // The page ends at the hinge and the inspector starts after it.
      expect(WORKSPACE_PEEK_WIDTH + pageWidth(panes)).toBe(hinge.x);
      expect(704 - (panes.auxiliaryPaneWidth ?? 0)).toBe(hinge.x + hinge.width);
    });

    it("keeps the hinge between the sidebar and the page at the sidebar end", () => {
      const { layout, panes } = panesFor({ width: 704, rail: 0, hinge, focus: "sidebar" });
      expect(layout).toMatchObject({ listPaneWidth: 340, listPaneGap: 24 });
      expect(panes).toMatchObject({
        primarySidebarRevealedWidth: 364,
        auxiliaryPaneRevealedWidth: WORKSPACE_PEEK_WIDTH,
        auxiliaryPaneGap: 0,
      });
    });

    it("keeps an off-center hinge outside the conversation at both ends of the carousel", () => {
      const width = 900;
      const hinge = { x: 580, width: 24 };
      const options = { width, hinge, contentEndGap: ANDROID_WORKSPACE_CONTENT_END_GAP };
      const sidebar = panesFor({ ...options, focus: "sidebar" }).panes;
      const inspector = panesFor({ ...options, focus: "inspector" }).panes;

      expect(sidebar.carousel).toBe("sidebar");
      expect(RAIL + sidebar.primarySidebarRevealedWidth).toBe(hinge.x + hinge.width);
      expect(pageWidth(sidebar) - ANDROID_WORKSPACE_CONTENT_END_GAP).toBe(268);
      expect(inspector.carousel).toBe("inspector");
      expect(inspector.auxiliaryPaneGap).toBe(hinge.width);
      expect(RAIL + WORKSPACE_PEEK_WIDTH + pageWidth(inspector)).toBe(hinge.x);
      expect(width - inspector.auxiliaryPaneRevealedWidth).toBe(hinge.x + hinge.width);
    });

    it.each([
      { case: "a seamless fold", hinge: { x: 352, width: 0 } },
      { case: "a hinge that would squeeze the page", hinge: { x: 250, width: 20 } },
      {
        case: "a hinge that leaves no room for the peek beside the page",
        hinge: { x: 408, width: 24 },
      },
      { case: "no hinge", hinge: null },
    ])("splits evenly beside $case", ({ hinge: candidate }) => {
      expect(
        deriveFileInspectorPaneLayout({
          layout: deriveLayout({ width: 704, height: 840 }),
          viewportWidth: 704,
          hinge: candidate,
          leadingWidth: 0,
        }),
      ).toEqual({ supported: true, width: 340, hingeGap: 0 });
    });

    it("ignores a hinge where all three columns fit", () => {
      expect(
        deriveFileInspectorPaneLayout({
          layout: deriveLayout({ width: 1_280, height: 800 }),
          viewportWidth: 1_280,
          hinge: { x: 640, width: 24 },
          leadingWidth: 0,
        }),
      ).toEqual({ supported: true, width: 512, hingeGap: 0 });
    });
  });
});
