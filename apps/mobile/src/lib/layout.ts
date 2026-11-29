import { scaledTypographyLineHeight } from "./appearancePreferences";
import { MOBILE_TYPOGRAPHY } from "./typography";
import type { NativeLayoutMetrics } from "./reserved-regions";

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

const MEDIUM_LAYOUT_MIN_WIDTH = 600;
const EXPANDED_LAYOUT_MIN_WIDTH = 720;
const SPLIT_LAYOUT_MIN_HEIGHT = 600;

const SPLIT_SIDEBAR_MIN_WIDTH = 280;
const SPLIT_SIDEBAR_DEFAULT_MAX_WIDTH = 380;

export const CHAT_CONTENT_MAX_WIDTH = 960;
// Limit Android reading width for wide foldables and keyboard-open split views.
export const ANDROID_READING_MAX_WIDTH = 640;
// min-h-8 uses the 14px rem configured in metro.config.js.
export const THREAD_WORK_ROW_MIN_HEIGHT = 28;

export function deriveThreadArrangementSizing(input: {
  readonly baseFontSize: number;
  readonly fontScale: number;
}) {
  const bodyLineHeight = scaledTypographyLineHeight(MOBILE_TYPOGRAPHY.body, input.baseFontSize);
  const headerLineHeight = scaledTypographyLineHeight(
    MOBILE_TYPOGRAPHY.footnote,
    input.baseFontSize,
  );
  return {
    rowHeight: Math.max(56, Math.ceil(2 * bodyLineHeight * input.fontScale) + 10),
    headerHeight: Math.max(48, Math.ceil(headerLineHeight * input.fontScale) + 24),
  };
}

export function deriveThreadWorkLogSizing(input: {
  readonly baseFontSize: number;
  readonly fontScale: number;
}) {
  const lineHeight = scaledTypographyLineHeight(MOBILE_TYPOGRAPHY.footnote, input.baseFontSize);
  return {
    textSizeKey: `${input.baseFontSize}:${input.fontScale}`,
    estimatedRowHeight: Math.max(
      THREAD_WORK_ROW_MIN_HEIGHT,
      Math.ceil(lineHeight * input.fontScale),
    ),
    // Accessibility scaling can exceed authored line heights; leave those rows measured.
    fixedRowHeight:
      input.fontScale <= 1 && lineHeight <= THREAD_WORK_ROW_MIN_HEIGHT
        ? THREAD_WORK_ROW_MIN_HEIGHT
        : undefined,
  };
}

const AUXILIARY_PANE_MIN_WIDTH = 260;
// UIKit's inspector column needs room for its own minimums beside the page.
const NATIVE_INSPECTOR_MIN_VIEWPORT_WIDTH = 820;
// Narrower workspaces show two of the sidebar, page and inspector at a time, so the page and
// inspector split the width evenly.
const INSPECTOR_EVEN_SPLIT_MAX_WIDTH = 1000;
/** The edge of a tucked pane left showing by the workspace carousel. */
export const WORKSPACE_PEEK_WIDTH = 24;
export const ANDROID_WORKSPACE_CONTENT_END_GAP = 4;
// When the inspector opens on a narrow JS split, the sidebar leaves its peek behind.
const JS_INSPECTOR_MIN_VIEWPORT_WIDTH = 2 * AUXILIARY_PANE_MIN_WIDTH + WORKSPACE_PEEK_WIDTH;
// Reserve this much page width when fitting three columns or resizing a tablet split.
export const INSPECTOR_MIN_MAIN_WIDTH = 320;

/**
 * The window's width class. Compact: the sidebar is the root and pages push over it. Medium: the
 * sidebar floats over the content. Expanded: the sidebar sits beside the content.
 */
export type LayoutVariant = "compact" | "medium" | "expanded";

export interface Layout {
  readonly variant: LayoutVariant;
  /** Medium or expanded: pages replace the content beside the sidebar instead of pushing. */
  readonly usesSplitView: boolean;
  readonly listPaneWidth: number | null;
  readonly listPaneGap?: number;
  readonly shellPadding: number;
}

/** The iOS split's preferred sidebar column width, which the tab bar over a page also takes. */
export function nativeSidebarColumnWidth(layout: Layout) {
  return (layout.listPaneWidth ?? 320) + (layout.listPaneGap ?? 0) / 2;
}

/** Which end of the workspace carousel shows while the inspector is open beside the page. */
export type WorkspaceCarouselFocus = "inspector" | "sidebar";
/**
 * Where the sidebar, page and inspector can't all fit, they form one sliding strip: the page
 * beside the inspector with the sidebar's edge peeking at the left, or the sidebar beside the
 * page with the inspector's edge peeking at the right. "none" when the columns fit, or no
 * inspector is open.
 */
export type WorkspaceCarousel = "none" | WorkspaceCarouselFocus;

export interface AuxiliaryPaneResize {
  readonly pairWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number;
}

export interface WorkspacePaneLayout {
  readonly carousel: WorkspaceCarousel;
  readonly primarySidebarVisible: boolean;
  /** How much of the sidebar shows: all of it, its peek edge, or none, floating or not. */
  readonly primarySidebarRevealedWidth: number;
  /** Whether the sidebar shows once a collapsed split expands; independent of the current width. */
  readonly primarySidebarWhenExpanded: boolean;
  readonly primarySidebarSuppressedByAuxiliary: boolean;
  readonly contentPaneWidth: number;
  readonly supportsAuxiliaryPane: boolean;
  readonly auxiliaryPaneVisible: boolean;
  readonly auxiliaryPaneWidth: number | null;
  /** How much of the inspector shows: all of it, its peek edge, or none. */
  readonly auxiliaryPaneRevealedWidth: number;
  /** A physical hinge gap between the page and the inspector, which neither may cover. */
  readonly auxiliaryPaneGap: number;
  readonly auxiliaryPaneResize: AuxiliaryPaneResize | null;
}

export interface FileInspectorPaneLayout {
  readonly supported: boolean;
  readonly width: number | null;
  /** A physical hinge gap the inspector starts after; it can't be resized across it. */
  readonly hingeGap: number;
}

export function deriveLayout(input: {
  readonly width: number;
  readonly height: number;
  readonly nativeMetrics?: NativeLayoutMetrics | null;
  readonly nativeWorkspace?: boolean;
}): Layout {
  const { width, height } = input;
  const metrics = input.nativeMetrics;
  const usableWidth = width - (metrics?.safeArea.left ?? 0) - (metrics?.safeArea.right ?? 0);
  // UIKit retains split columns below the generic tablet breakpoint. Native
  // columns follow its size class while reserving room for both column minimums.
  // Unfolded in portrait, the inner display reports neither a side bar nor a
  // fold, only its hinge.
  const hasDuoGeometry =
    metrics &&
    (metrics.hasHinge === true ||
      metrics.verticalBarEdge !== "none" ||
      metrics.reservedRegions.some((region) => region.kind === "division"));
  const variant: LayoutVariant =
    metrics && (input.nativeWorkspace || hasDuoGeometry)
      ? metrics.horizontalSizeClass === "regular" &&
        usableWidth >= SPLIT_SIDEBAR_MIN_WIDTH + 320 &&
        (input.nativeWorkspace || height >= 400)
        ? // The native split floats its sidebar over an unfolded portrait Duo.
          input.nativeWorkspace === true && metrics.hasHinge === true && width < height
          ? "medium"
          : "expanded"
        : "compact"
      : height < SPLIT_LAYOUT_MIN_HEIGHT || width < MEDIUM_LAYOUT_MIN_WIDTH
        ? "compact"
        : width >= EXPANDED_LAYOUT_MIN_WIDTH
          ? "expanded"
          : // Only the Android shell floats a sidebar over a page; iOS keeps its phone stack.
            metrics
            ? "compact"
            : "medium";

  if (variant === "compact") {
    return {
      variant,
      usesSplitView: false,
      listPaneWidth: null,
      shellPadding: 0,
    };
  }

  const division = metrics?.reservedRegions.find(
    (region) =>
      region.kind === "division" &&
      region.height >= height / 2 &&
      region.x - metrics.safeArea.left >= SPLIT_SIDEBAR_MIN_WIDTH &&
      width - region.x - region.width - metrics.safeArea.right >= 320,
  );
  return {
    variant,
    usesSplitView: true,
    listPaneWidth:
      division?.x ??
      (input.nativeWorkspace === true && variant === "medium"
        ? 350
        : clamp(
            Math.round(width * 0.32),
            SPLIT_SIDEBAR_MIN_WIDTH,
            SPLIT_SIDEBAR_DEFAULT_MAX_WIDTH,
          )),
    ...(division ? { listPaneGap: division.width } : {}),
    shellPadding: 0,
  };
}

export interface VerticalHinge {
  readonly x: number;
  readonly width: number;
}

/**
 * Moves the list/detail split onto a book-posture hinge so neither pane straddles the crease.
 * `leadingWidth` is chrome left of the list pane, such as the Android navigation rail.
 */
export function alignListPaneToHinge(input: {
  readonly layout: Layout;
  readonly hinge: VerticalHinge | null;
  readonly viewportWidth: number;
  readonly leadingWidth: number;
  readonly contentEndGap?: number;
}): Layout {
  const { layout, hinge } = input;
  if (!layout.usesSplitView || hinge === null) return layout;
  const split = usableHingeSplit({
    hinge,
    viewportWidth: input.viewportWidth - input.leadingWidth,
    leadingWidth: input.leadingWidth,
    contentEndGap: input.contentEndGap ?? 0,
  });
  return split === null ? layout : { ...layout, listPaneWidth: split.left, listPaneGap: split.gap };
}

/**
 * Whether the workspace root must keep the primary sidebar open. Native split
 * columns keep a sidebar toggle in the empty detail header, so only they may
 * collapse it there. Compact layouts stay pinned so a reveal request (such as
 * focusing search) cannot flip the saved preference for a later split view.
 */
/** Home's list, or the Settings list in its place, with no detail selected. */
export function isWorkspaceListPath(pathname: string): boolean {
  return pathname === "/" || pathname === "/settings";
}

export function isPrimarySidebarPinned(input: {
  readonly pathname: string;
  readonly nativeWorkspace: boolean;
  readonly usesSplitView: boolean;
}): boolean {
  return isWorkspaceListPath(input.pathname) && !(input.nativeWorkspace && input.usesSplitView);
}

export function deriveWorkspacePaneLayout(input: {
  readonly layout: Layout;
  readonly viewportWidth: number;
  /** Width UIKit keeps out of its columns, such as the Duo's system bar. */
  readonly horizontalSafeArea?: number;
  readonly nativeWorkspace?: boolean;
  /** Whether the sidebar floats over the content rather than taking its room; medium by default. */
  readonly primarySidebarFloats?: boolean;
  readonly primarySidebarPreferredVisible: boolean;
  readonly auxiliaryPanePreferredVisible: boolean;
  readonly auxiliaryPaneWidthFraction?: number | null;
  readonly contentEndGap?: number;
  /** The native inspector column's width; UIKit lays it out, not this layout. */
  readonly nativeInspectorWidth?: number;
  readonly hinge?: VerticalHinge | null;
  /** Chrome left of the workspace, such as the Android navigation rail. */
  readonly leadingWidth?: number;
  readonly carouselFocus?: WorkspaceCarouselFocus;
}): WorkspacePaneLayout {
  const viewportWidth = Math.max(0, input.viewportWidth);
  const nativeWorkspace = input.nativeWorkspace === true;
  const floats = input.primarySidebarFloats ?? input.layout.variant === "medium";
  const sidebarWidth = (input.layout.listPaneWidth ?? 0) + (input.layout.listPaneGap ?? 0);
  const preferredPrimarySidebarVisible =
    input.layout.usesSplitView && input.primarySidebarPreferredVisible;
  const contentEndGap = input.contentEndGap ?? 0;
  const fileInspector = deriveFileInspectorPaneLayout({
    layout: input.layout,
    viewportWidth,
    contentEndGap,
    nativeWorkspace,
    hinge: input.hinge,
    leadingWidth: input.leadingWidth,
  });
  const auxiliaryPaneVisible = fileInspector.supported && input.auxiliaryPanePreferredVisible;
  const inspectorWidth = nativeWorkspace
    ? (input.nativeInspectorWidth ?? null)
    : fileInspector.width;
  const columnsCrowded =
    inspectorWidth !== null &&
    input.layout.listPaneWidth !== null &&
    viewportWidth -
      (nativeWorkspace ? (input.horizontalSafeArea ?? 0) : 0) -
      sidebarWidth -
      inspectorWidth -
      contentEndGap <
      INSPECTOR_MIN_MAIN_WIDTH;
  // UIKit owns the native columns, so only the JS columns slide as a strip.
  const carousel: WorkspaceCarousel =
    auxiliaryPaneVisible && columnsCrowded && !nativeWorkspace
      ? (input.carouselFocus ?? "inspector")
      : "none";
  const primarySidebarSuppressedByAuxiliary =
    preferredPrimarySidebarVisible &&
    auxiliaryPaneVisible &&
    columnsCrowded &&
    (carousel === "none" ? !floats : carousel === "inspector");
  const primarySidebarVisible =
    carousel === "sidebar" ||
    (preferredPrimarySidebarVisible && !primarySidebarSuppressedByAuxiliary);
  const primarySidebarRevealedWidth =
    carousel === "inspector" ? WORKSPACE_PEEK_WIDTH : primarySidebarVisible ? sidebarWidth : 0;
  // The carousel's sidebar always takes its room: it is one strip with the page.
  const primarySidebarTakesRoom = carousel !== "none" || !floats;

  // Base the carousel on the default inspector geometry so resizing the pair can't move the
  // sidebar into or out of the row under the gesture.
  const pairWidth =
    viewportWidth -
    (columnsCrowded
      ? WORKSPACE_PEEK_WIDTH
      : preferredPrimarySidebarVisible && !floats
        ? sidebarWidth
        : 0);
  const resize =
    !nativeWorkspace && fileInspector.supported && fileInspector.hingeGap === 0
      ? auxiliaryPaneResizeBounds(viewportWidth, pairWidth, contentEndGap)
      : null;
  const auxiliaryPaneWidth =
    resize === null
      ? fileInspector.width
      : constrainAuxiliaryPaneWidth(
          pairWidth * (input.auxiliaryPaneWidthFraction ?? defaultInspectorFraction(viewportWidth)),
          resize,
        );

  return {
    carousel,
    primarySidebarVisible,
    primarySidebarRevealedWidth,
    primarySidebarWhenExpanded: input.primarySidebarPreferredVisible,
    primarySidebarSuppressedByAuxiliary,
    contentPaneWidth: Math.max(
      0,
      viewportWidth - (primarySidebarTakesRoom ? primarySidebarRevealedWidth : 0),
    ),
    supportsAuxiliaryPane: fileInspector.supported,
    auxiliaryPaneVisible,
    auxiliaryPaneWidth,
    auxiliaryPaneRevealedWidth: !auxiliaryPaneVisible
      ? 0
      : carousel === "sidebar"
        ? WORKSPACE_PEEK_WIDTH
        : (auxiliaryPaneWidth ?? 0),
    auxiliaryPaneGap: auxiliaryPaneVisible && carousel !== "sidebar" ? fileInspector.hingeGap : 0,
    auxiliaryPaneResize:
      auxiliaryPaneVisible &&
      carousel !== "sidebar" &&
      resize !== null &&
      resize.maxWidth > resize.minWidth
        ? resize
        : null,
  };
}

/**
 * UIKit drops the inspector column, and refuses to show it again, once the page beside it would
 * fall under its minimum inside the safe area (the Duo's system bar takes width from the window).
 */
export function nativeInspectorColumnWidth(input: {
  readonly viewportWidth: number;
  readonly horizontalSafeArea: number;
  readonly fraction: number;
}) {
  const { viewportWidth } = input;
  const maxWidth = Math.min(
    viewportWidth * 0.6,
    viewportWidth - input.horizontalSafeArea - INSPECTOR_MIN_MAIN_WIDTH,
  );
  return Math.max(260, Math.min(maxWidth, viewportWidth * input.fraction));
}

export function deriveFileInspectorPaneLayout(input: {
  readonly layout: Layout;
  readonly viewportWidth: number;
  readonly contentEndGap?: number;
  readonly nativeWorkspace?: boolean;
  readonly hinge?: VerticalHinge | null;
  /** Chrome left of the workspace, such as the Android navigation rail. */
  readonly leadingWidth?: number;
}): FileInspectorPaneLayout {
  const viewportWidth = Math.max(0, input.viewportWidth);
  const nativeWorkspace = input.nativeWorkspace === true;
  const contentEndGap = input.contentEndGap ?? 0;
  const supported =
    input.layout.usesSplitView &&
    viewportWidth >=
      (nativeWorkspace
        ? NATIVE_INSPECTOR_MIN_VIEWPORT_WIDTH
        : JS_INSPECTOR_MIN_VIEWPORT_WIDTH + contentEndGap);
  if (!supported) return { supported, width: null, hingeGap: 0 };
  const evenSplit = !nativeWorkspace && viewportWidth < INSPECTOR_EVEN_SPLIT_MAX_WIDTH;
  const pairWidth = evenSplit ? viewportWidth - WORKSPACE_PEEK_WIDTH : viewportWidth;
  const hinge = input.hinge ?? null;
  const hingeSplit =
    evenSplit && hinge !== null && hinge.width > 0
      ? usableHingeSplit({
          viewportWidth,
          contentEndGap,
          hinge,
          leadingWidth: input.leadingWidth ?? 0,
        })
      : null;
  if (hingeSplit !== null) {
    return { supported, width: hingeSplit.right, hingeGap: hingeSplit.gap };
  }
  return {
    supported,
    width: constrainAuxiliaryPaneWidth(
      pairWidth * (evenSplit ? 0.5 : 0.4),
      auxiliaryPaneResizeBounds(viewportWidth, pairWidth, contentEndGap),
    ),
    hingeGap: 0,
  };
}

/** Both carousel positions need room for the conversation, its inset and the tucked pane's edge. */
function usableHingeSplit(input: {
  readonly viewportWidth: number;
  readonly contentEndGap: number;
  readonly hinge: VerticalHinge;
  readonly leadingWidth: number;
}): { readonly left: number; readonly right: number; readonly gap: number } | null {
  const { hinge, leadingWidth, viewportWidth, contentEndGap } = input;
  const left = hinge.x - leadingWidth;
  const right = viewportWidth - left - hinge.width;
  const minWidth = AUXILIARY_PANE_MIN_WIDTH + WORKSPACE_PEEK_WIDTH + contentEndGap;
  return left >= minWidth && right >= minWidth ? { left, right, gap: hinge.width } : null;
}

function defaultInspectorFraction(viewportWidth: number): number {
  return viewportWidth < INSPECTOR_EVEN_SPLIT_MAX_WIDTH ? 0.5 : 0.4;
}

function auxiliaryPaneResizeBounds(
  viewportWidth: number,
  pairWidth: number,
  contentEndGap: number,
): AuxiliaryPaneResize {
  const minMainWidth =
    viewportWidth < INSPECTOR_EVEN_SPLIT_MAX_WIDTH
      ? AUXILIARY_PANE_MIN_WIDTH
      : INSPECTOR_MIN_MAIN_WIDTH;
  return {
    pairWidth,
    minWidth: AUXILIARY_PANE_MIN_WIDTH,
    maxWidth: Math.max(AUXILIARY_PANE_MIN_WIDTH, pairWidth - contentEndGap - minMainWidth),
  };
}

export function constrainAuxiliaryPaneWidth(
  preferredWidth: number,
  bounds: Pick<AuxiliaryPaneResize, "minWidth" | "maxWidth">,
): number {
  "worklet";
  const width = Number.isFinite(preferredWidth) ? Math.round(preferredWidth) : bounds.minWidth;
  return Math.min(Math.max(width, bounds.minWidth), bounds.maxWidth);
}

export function deriveCenteredContentHorizontalPadding(input: {
  readonly viewportWidth: number;
  readonly maxContentWidth: number | null;
  readonly minimumPadding: number;
}): number {
  const viewportWidth = Number.isFinite(input.viewportWidth) ? Math.max(0, input.viewportWidth) : 0;
  const minimumPadding = Number.isFinite(input.minimumPadding)
    ? Math.max(0, input.minimumPadding)
    : 0;

  if (
    input.maxContentWidth === null ||
    !Number.isFinite(input.maxContentWidth) ||
    input.maxContentWidth <= 0
  ) {
    return minimumPadding;
  }

  return minimumPadding + Math.max(0, (viewportWidth - input.maxContentWidth) / 2);
}
