import type { DeviceType } from "../../lib/device-type";
import type { VerticalHinge } from "../../lib/layout";
import type { NativeLayoutMetrics, ReservedRegion } from "../../lib/reserved-regions";

export type BotSheetLayoutMode =
  | "vertical-rail-compact"
  | "vertical-rail-docked"
  | "horizontal-bar-overlay"
  | "phone-sheet";

export interface BotSheetLayout {
  readonly mode: BotSheetLayoutMode;
  readonly railEdge: "left" | "right" | null;
  readonly railWidth: number;
  /** True when iOS owns the vertical bar edge (iPhone Duo folded and landscape). */
  readonly usesNativeVerticalBar: boolean;
  /** Top clearance inside the vertical rail below the system status block or status bar. */
  readonly railTopInset: number;
  /** True when the sheet fills the viewport without a rounded top gap or drag grabber. */
  readonly fullScreenSheet: boolean;
  /** True when the work panel docks beside the conversation instead of sliding over it. */
  readonly dockedWorkPanel: boolean;
  /** Width of the docked work column or slide-over work drawer. */
  readonly workPaneWidth: number;
  /** Width of the conversation pane when the work panel is docked (or full content width). */
  readonly chatPaneWidth: number;
  /** Width of the conversation pane when the docked work panel is hidden. */
  readonly chatPaneWidthCollapsed: number;
  /** Physical crease gap between docked conversation and work panes, or 0. */
  readonly hingeGap: number;
  /** Offset from the rail edge for an overlay drawer so it clears a native vertical bar. */
  readonly overlayRailInset: number;
}

export interface BotSheetLayoutInput {
  readonly width: number;
  readonly height: number;
  readonly deviceType: DeviceType;
  readonly nativeMetrics: NativeLayoutMetrics | null;
  readonly windowHinge: VerticalHinge | null;
  readonly safeAreaTop: number;
  readonly safeAreaLeft: number;
  readonly safeAreaRight: number;
}

const NATIVE_VERTICAL_RAIL_FALLBACK_WIDTH = 84;
const SYNTHETIC_VERTICAL_RAIL_WIDTH = 72;
const DUO_FOLDED_RAIL_STATUS_CLEARANCE = 112;
const DUO_LANDSCAPE_RAIL_STATUS_CLEARANCE = 84;
const PORTRAIT_OVERLAY_DRAWER_WIDTH = 350;
const PHONE_DRAWER_MAX_WIDTH = 380;
const CONVERSATION_PEEK = 56;
const FOLDED_RAIL_CONVERSATION_PEEK = 36;
const PORTRAIT_OVERLAY_MIN_WIDTH = 600;
const COMPACT_VERTICAL_RAIL_MIN_WIDTH = 445;
const COMPACT_VERTICAL_RAIL_MIN_HEIGHT = 500;
const DOCKED_MIN_WIDTH = 720;
const DOCKED_MIN_HEIGHT = 500;
const DOCKED_CHAT_MIN_WIDTH = 320;
const DOCKED_WORK_MIN_WIDTH = 300;
const DOCKED_WORK_MAX_WIDTH = 460;
const DOCKED_WORK_FRACTION = 0.45;
const COMPACT_LANDSCAPE_MAX_HEIGHT = 500;
const FLOATING_HEADER_BOTTOM_GAP = 8;
const HEADER_FADE_TAIL = 20;

export interface BotFloatingTopInsetInput {
  readonly estimatedTopInset: number;
  readonly measuredHeaderHeight: number | null;
  readonly bottomGap?: number;
}

export function resolveBotFloatingTopInset(input: BotFloatingTopInsetInput): number {
  if (input.measuredHeaderHeight !== null && input.measuredHeaderHeight > 0) {
    return Math.ceil(input.measuredHeaderHeight) + (input.bottomGap ?? FLOATING_HEADER_BOTTOM_GAP);
  }
  return Math.max(0, Math.ceil(input.estimatedTopInset));
}

export interface SheetHeaderFadeMetrics {
  readonly totalHeight: number;
  readonly solidStopPercent: number;
}

export function deriveSheetHeaderFadeMetrics(input: {
  readonly headerHeight: number;
  readonly topInset: number;
}): SheetHeaderFadeMetrics {
  const headerHeight = Math.max(0, input.headerHeight);
  const totalHeight = Math.max(
    Math.ceil(input.topInset) + HEADER_FADE_TAIL,
    Math.ceil(headerHeight) + HEADER_FADE_TAIL,
  );
  const solidStopPercent =
    totalHeight > 0 ? clamp(Math.round((headerHeight / totalHeight) * 100), 45, 82) : 45;
  return { totalHeight, solidStopPercent };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function railOcclusionBottom(
  regions: ReadonlyArray<ReservedRegion>,
  edge: "left" | "right",
  windowWidth: number,
  railWidth: number,
): number {
  let bottom = 0;
  for (const region of regions) {
    if (region.kind !== "occlusion") continue;
    const inRail =
      edge === "right" ? region.x + region.width > windowWidth - railWidth : region.x < railWidth;
    if (!inRail) continue;
    if (region.y <= 160) {
      bottom = Math.max(bottom, region.y + region.height);
    }
  }
  return bottom;
}

function findVerticalSplitHinge(input: {
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly contentStartX: number;
  readonly contentWidth: number;
  readonly nativeMetrics: NativeLayoutMetrics | null;
  readonly windowHinge: VerticalHinge | null;
}): { readonly chatWidth: number; readonly workWidth: number; readonly gap: number } | null {
  const division = input.nativeMetrics?.reservedRegions.find(
    (region) => region.kind === "division" && region.height >= input.windowHeight / 2,
  );
  const crease = division
    ? { x: division.x, width: division.width }
    : input.windowHinge
      ? { x: input.windowHinge.x, width: input.windowHinge.width }
      : null;
  if (!crease) return null;

  const chatWidth = Math.round(crease.x - input.contentStartX);
  const gap = Math.max(0, Math.round(crease.width));
  const workWidth = Math.round(input.contentWidth - chatWidth - gap);
  if (chatWidth < DOCKED_CHAT_MIN_WIDTH || workWidth < DOCKED_WORK_MIN_WIDTH) {
    return null;
  }
  return { chatWidth, workWidth, gap };
}

function deriveDockedSplit(input: {
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly contentStartX: number;
  readonly contentWidth: number;
  readonly nativeMetrics: NativeLayoutMetrics | null;
  readonly windowHinge: VerticalHinge | null;
}) {
  const hinged = findVerticalSplitHinge(input);
  if (hinged !== null) return hinged;
  const maxWork = Math.max(DOCKED_WORK_MIN_WIDTH, input.contentWidth - DOCKED_CHAT_MIN_WIDTH);
  const workWidth = clamp(
    Math.round(input.contentWidth * DOCKED_WORK_FRACTION),
    DOCKED_WORK_MIN_WIDTH,
    Math.min(DOCKED_WORK_MAX_WIDTH, maxWork),
  );
  return {
    chatWidth: Math.max(0, Math.round(input.contentWidth - workWidth)),
    workWidth,
    gap: 0,
  };
}

/** Maps window, Duo vertical bar, and foldable hinge metrics to one of four bot sheet postures. */
export function deriveBotSheetLayout(input: BotSheetLayoutInput): BotSheetLayout {
  const width = Math.max(0, Math.round(input.width));
  const height = Math.max(0, Math.round(input.height));
  const metrics = input.nativeMetrics;
  const nativeVerticalEdge =
    metrics && metrics.verticalBarEdge !== "none" ? metrics.verticalBarEdge : null;

  if (nativeVerticalEdge !== null) {
    const rawSafeEdge =
      nativeVerticalEdge === "right" ? metrics!.safeArea.right : metrics!.safeArea.left;
    const railWidth = Math.round(
      rawSafeEdge > 0 ? rawSafeEdge : NATIVE_VERTICAL_RAIL_FALLBACK_WIDTH,
    );
    const outerSideInset =
      nativeVerticalEdge === "right" ? metrics!.safeArea.left : metrics!.safeArea.right;
    const contentWidth = Math.max(0, width - railWidth - outerSideInset);
    const contentStartX = nativeVerticalEdge === "left" ? railWidth : outerSideInset;
    const isRegularLandscape =
      metrics!.horizontalSizeClass === "regular" &&
      contentWidth >= DOCKED_CHAT_MIN_WIDTH + DOCKED_WORK_MIN_WIDTH;

    const baseClearance = isRegularLandscape
      ? DUO_LANDSCAPE_RAIL_STATUS_CLEARANCE
      : DUO_FOLDED_RAIL_STATUS_CLEARANCE;
    const measuredOcclusion = railOcclusionBottom(
      metrics!.reservedRegions,
      nativeVerticalEdge,
      width,
      railWidth,
    );
    const railTopInset = Math.max(
      baseClearance,
      measuredOcclusion > 0 ? Math.ceil(measuredOcclusion) + 8 : 0,
      Math.ceil(input.safeAreaTop),
    );

    if (isRegularLandscape) {
      const split = deriveDockedSplit({
        windowWidth: width,
        windowHeight: height,
        contentStartX,
        contentWidth,
        nativeMetrics: metrics,
        windowHinge: input.windowHinge,
      });
      return {
        mode: "vertical-rail-docked",
        railEdge: nativeVerticalEdge,
        railWidth,
        usesNativeVerticalBar: true,
        railTopInset,
        fullScreenSheet: true,
        dockedWorkPanel: true,
        workPaneWidth: split.workWidth,
        chatPaneWidth: split.chatWidth,
        chatPaneWidthCollapsed: contentWidth,
        hingeGap: split.gap,
        overlayRailInset: 0,
      };
    }

    const drawerWidth = Math.max(
      240,
      Math.min(contentWidth - FOLDED_RAIL_CONVERSATION_PEEK, PORTRAIT_OVERLAY_DRAWER_WIDTH),
    );
    return {
      mode: "vertical-rail-compact",
      railEdge: nativeVerticalEdge,
      railWidth,
      usesNativeVerticalBar: true,
      railTopInset,
      fullScreenSheet: true,
      dockedWorkPanel: false,
      workPaneWidth: drawerWidth,
      chatPaneWidth: contentWidth,
      chatPaneWidthCollapsed: contentWidth,
      hingeGap: 0,
      overlayRailInset: railWidth,
    };
  }

  const usableHorizontalInset = Math.max(0, Math.round(input.safeAreaLeft + input.safeAreaRight));
  const syntheticRailWidth = SYNTHETIC_VERTICAL_RAIL_WIDTH + Math.round(input.safeAreaRight);
  const dockedContentWidth = Math.max(
    0,
    width - syntheticRailWidth - Math.round(input.safeAreaLeft),
  );
  const canDockWideLandscape =
    width >= DOCKED_MIN_WIDTH &&
    height >= DOCKED_MIN_HEIGHT &&
    width >= height &&
    dockedContentWidth >= DOCKED_CHAT_MIN_WIDTH + DOCKED_WORK_MIN_WIDTH;

  if (canDockWideLandscape) {
    const split = deriveDockedSplit({
      windowWidth: width,
      windowHeight: height,
      contentStartX: Math.round(input.safeAreaLeft),
      contentWidth: dockedContentWidth,
      nativeMetrics: metrics,
      windowHinge: input.windowHinge,
    });
    return {
      mode: "vertical-rail-docked",
      railEdge: "right",
      railWidth: syntheticRailWidth,
      usesNativeVerticalBar: false,
      railTopInset: Math.max(12, Math.ceil(input.safeAreaTop) + 12),
      fullScreenSheet: true,
      dockedWorkPanel: true,
      workPaneWidth: split.workWidth,
      chatPaneWidth: split.chatWidth,
      chatPaneWidthCollapsed: dockedContentWidth,
      hingeGap: split.gap,
      overlayRailInset: 0,
    };
  }

  const isPortraitOverlay =
    width >= PORTRAIT_OVERLAY_MIN_WIDTH &&
    (width < height || input.deviceType === "duo-unfolded" || input.deviceType === "pad");

  if (isPortraitOverlay) {
    const contentWidth = Math.max(0, width - usableHorizontalInset);
    return {
      mode: "horizontal-bar-overlay",
      railEdge: null,
      railWidth: 0,
      usesNativeVerticalBar: false,
      railTopInset: 0,
      fullScreenSheet: true,
      dockedWorkPanel: false,
      workPaneWidth: Math.max(
        260,
        Math.min(contentWidth - CONVERSATION_PEEK, PORTRAIT_OVERLAY_DRAWER_WIDTH),
      ),
      chatPaneWidth: contentWidth,
      chatPaneWidthCollapsed: contentWidth,
      hingeGap: 0,
      overlayRailInset: 0,
    };
  }

  const canShowCompactVerticalRail =
    width >= COMPACT_VERTICAL_RAIL_MIN_WIDTH &&
    width < PORTRAIT_OVERLAY_MIN_WIDTH &&
    height >= COMPACT_VERTICAL_RAIL_MIN_HEIGHT;

  if (canShowCompactVerticalRail) {
    const compactContentWidth = dockedContentWidth;
    const drawerWidth = Math.max(
      240,
      Math.min(compactContentWidth - FOLDED_RAIL_CONVERSATION_PEEK, PORTRAIT_OVERLAY_DRAWER_WIDTH),
    );
    return {
      mode: "vertical-rail-compact",
      railEdge: "right",
      railWidth: syntheticRailWidth,
      usesNativeVerticalBar: false,
      railTopInset: Math.max(12, Math.ceil(input.safeAreaTop) + 12),
      fullScreenSheet: true,
      dockedWorkPanel: false,
      workPaneWidth: drawerWidth,
      chatPaneWidth: compactContentWidth,
      chatPaneWidthCollapsed: compactContentWidth,
      hingeGap: 0,
      overlayRailInset: syntheticRailWidth,
    };
  }

  const contentWidth = Math.max(0, width - usableHorizontalInset);
  return {
    mode: "phone-sheet",
    railEdge: null,
    railWidth: 0,
    usesNativeVerticalBar: false,
    railTopInset: 0,
    fullScreenSheet: height < COMPACT_LANDSCAPE_MAX_HEIGHT,
    dockedWorkPanel: false,
    workPaneWidth: Math.max(240, Math.min(width - CONVERSATION_PEEK, PHONE_DRAWER_MAX_WIDTH)),
    chatPaneWidth: contentWidth,
    chatPaneWidthCollapsed: contentWidth,
    hingeGap: 0,
    overlayRailInset: 0,
  };
}
