import { HeaderHeightContext } from "@react-navigation/elements";
import { use, useState, type ReactNode } from "react";
import { Dimensions, Platform, View, type ColorValue } from "react-native";
import {
  initialWindowMetrics,
  SafeAreaProvider,
  SafeAreaView,
} from "react-native-safe-area-context";
import { deriveLayout, nativeSidebarColumnWidth } from "../lib/layout";
import { IOS_NAV_BAR_HEIGHT } from "../lib/layoutMetrics";
import type { NativeLayoutMetrics, ReservedRegion } from "../lib/reserved-regions";
import {
  currentNativeLayoutMetrics,
  NativeColumnLayoutMetricsContext,
} from "./native-layout-metrics";
import { NativeLayoutObserver } from "./NativeLayoutObserver";
import {
  NativeWorkspaceTabActivityContext,
  WorkspaceColumnMetricsContext,
} from "./v5-workspace-context";

const METRIC_EPSILON = 0.5;
const MAX_CACHED_COLUMN_METRICS = 16;
// Remembers each column's real UIKit geometry per window size so remounts start with 0-delta metrics.
const lastMeasuredByColumn = new Map<string, NativeLayoutMetrics>();

function rememberColumnMetrics(key: string, metrics: NativeLayoutMetrics): void {
  if (lastMeasuredByColumn.has(key)) {
    lastMeasuredByColumn.delete(key);
  }
  lastMeasuredByColumn.set(key, metrics);
  while (lastMeasuredByColumn.size > MAX_CACHED_COLUMN_METRICS) {
    const oldest = lastMeasuredByColumn.keys().next().value;
    if (oldest === undefined) break;
    lastMeasuredByColumn.delete(oldest);
  }
}

function columnCacheKey(column: string | undefined, primary: boolean | undefined): string {
  const win = typeof Dimensions?.get === "function" ? Dimensions.get("window") : null;
  if (!win) return `${column ?? (primary ? "primary" : "detail")}:0x0`;
  return `${column ?? (primary ? "primary" : "detail")}:${Math.round(win.width)}x${Math.round(win.height)}`;
}

function sameNumber(a: number | undefined, b: number | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return Math.abs(a - b) <= METRIC_EPSILON;
}

function sameReservedRegions(
  a: ReadonlyArray<ReservedRegion>,
  b: ReadonlyArray<ReservedRegion>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.kind !== right.kind ||
      !sameNumber(left.x, right.x) ||
      !sameNumber(left.y, right.y) ||
      !sameNumber(left.width, right.width) ||
      !sameNumber(left.height, right.height)
    ) {
      return false;
    }
  }
  return true;
}

function sameNativeLayoutMetrics(a: NativeLayoutMetrics, b: NativeLayoutMetrics): boolean {
  return (
    sameNumber(a.width, b.width) &&
    sameNumber(a.height, b.height) &&
    a.hasHinge === b.hasHinge &&
    a.horizontalSizeClass === b.horizontalSizeClass &&
    a.verticalBarEdge === b.verticalBarEdge &&
    sameNumber(a.bottomBarInset, b.bottomBarInset) &&
    sameNumber(a.safeArea.top, b.safeArea.top) &&
    sameNumber(a.safeArea.bottom, b.safeArea.bottom) &&
    sameNumber(a.safeArea.left, b.safeArea.left) &&
    sameNumber(a.safeArea.right, b.safeArea.right) &&
    sameReservedRegions(a.reservedRegions, b.reservedRegions)
  );
}

function estimateInitialColumnMetrics(primary: boolean | undefined): NativeLayoutMetrics | null {
  const win = typeof Dimensions?.get === "function" ? Dimensions.get("window") : null;
  if (!win || win.width <= 0 || win.height <= 0) return null;
  const rootMetrics = currentNativeLayoutMetrics();
  const windowInsets = initialWindowMetrics?.insets;
  const isPad = Platform.OS === "ios" && Platform.isPad;
  const layout = deriveLayout({
    width: win.width,
    height: win.height,
    nativeMetrics: rootMetrics,
    nativeWorkspace: true,
  });
  const width = layout.usesSplitView
    ? primary
      ? Math.round(nativeSidebarColumnWidth(layout))
      : layout.variant === "expanded"
        ? Math.max(320, Math.round(win.width - nativeSidebarColumnWidth(layout)))
        : Math.round(win.width)
    : Math.round(win.width);
  const topInset =
    (rootMetrics?.safeArea.top ?? windowInsets?.top ?? (isPad ? 24 : 0)) + IOS_NAV_BAR_HEIGHT;
  const bottomInset = rootMetrics?.safeArea.bottom ?? windowInsets?.bottom ?? (isPad ? 20 : 0);
  const leftInset = primary ? (rootMetrics?.safeArea.left ?? windowInsets?.left ?? 0) : 0;
  const rightInset = primary ? 0 : (rootMetrics?.safeArea.right ?? windowInsets?.right ?? 0);
  return {
    width,
    height: Math.round(win.height),
    ...(rootMetrics?.hasHinge !== undefined ? { hasHinge: rootMetrics.hasHinge } : {}),
    horizontalSizeClass: layout.usesSplitView ? "regular" : "compact",
    verticalBarEdge: rootMetrics?.verticalBarEdge ?? "none",
    safeArea: {
      top: topInset,
      bottom: bottomInset,
      left: leftInset,
      right: rightInset,
    },
    reservedRegions: [],
    ...(rootMetrics?.bottomBarInset !== undefined
      ? { bottomBarInset: rootMetrics.bottomBarInset }
      : {}),
  };
}

export function NativeColumnContent(props: {
  readonly children: ReactNode;
  readonly primary?: boolean;
  readonly insetHorizontally?: boolean;
  readonly backgroundColor?: ColorValue;
  /** Shares this column's metrics across workspace tabs; see `WorkspaceColumnMetricsContext`. */
  readonly column?: string;
}) {
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const shared = use(WorkspaceColumnMetricsContext);
  const cacheKey = columnCacheKey(props.column, props.primary);
  const [seededMetrics] = useState<NativeLayoutMetrics | null>(
    () =>
      (props.column === undefined ? null : (shared?.byColumn.get(props.column) ?? null)) ??
      lastMeasuredByColumn.get(cacheKey) ??
      estimateInitialColumnMetrics(props.primary),
  );
  const [measured, setMeasured] = useState<NativeLayoutMetrics | null>(null);
  const fallbackMetrics =
    (props.column === undefined ? null : (shared?.byColumn.get(props.column) ?? null)) ??
    lastMeasuredByColumn.get(cacheKey) ??
    seededMetrics;
  const onMetrics = (next: NativeLayoutMetrics) => {
    // A hidden tab's insets lack the bars UIKit lays out only for the selected tab.
    if (tabActivity && !tabActivity.isActive()) return;
    rememberColumnMetrics(cacheKey, next);
    if (props.column !== undefined) shared?.publish(props.column, next);
    setMeasured((current) => {
      const baseline = current ?? fallbackMetrics;
      return baseline !== null && sameNativeLayoutMetrics(baseline, next) ? current : next;
    });
  };
  const metrics = measured ?? fallbackMetrics;
  return (
    <View
      className={props.primary ? "flex-1 bg-drawer" : "flex-1 bg-screen"}
      style={
        props.backgroundColor === undefined ? undefined : { backgroundColor: props.backgroundColor }
      }
    >
      <SafeAreaProvider initialMetrics={initialWindowMetrics} style={{ flex: 1 }}>
        <SafeAreaView
          edges={props.insetHorizontally === false ? [] : ["left", "right"]}
          style={{ flex: 1 }}
        >
          {/* Observe the inset body. UIKit can reserve other columns in its safe area. */}
          <View style={{ flex: 1 }}>
            <NativeLayoutObserver onChange={onMetrics} />
            <NativeColumnLayoutMetricsContext value={metrics}>
              <HeaderHeightContext value={metrics?.safeArea.top ?? undefined}>
                {props.children}
              </HeaderHeightContext>
            </NativeColumnLayoutMetricsContext>
          </View>
        </SafeAreaView>
      </SafeAreaProvider>
    </View>
  );
}
