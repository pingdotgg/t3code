import { HeaderHeightContext } from "@react-navigation/elements";
import { use, useLayoutEffect, useState } from "react";
import { Platform } from "react-native";

import { useAdaptiveWorkspaceLayout } from "../../features/layout/adaptive-workspace-context";
import { NATIVE_MAIL_SEARCH_TOOLBAR_CONTENT_INSET } from "../../features/layout/native-mail-search-toolbar";
import { useNativeMailSearchToolbar } from "../../native/use-native-mail-search-toolbar";
import type { AppBarSearch } from "./AppBar.types";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { IOS_NAV_BAR_HEIGHT } from "../../lib/layoutMetrics";
import { isDuoDevice } from "../../lib/device-type";
import { useScreenOptionsWriter } from "../../native/StackHeader";
import {
  readMainColumnTop,
  useDeviceType,
  useNativeColumnLayoutMetrics,
} from "../../native/native-layout-metrics";
import { useToolbarLayout } from "./useToolbarLayout";

/**
 * How far below the screen's top edge its AppBar ends: where content that scrolls under a
 * translucent bar starts, and where an overlay pinned under the bar goes. Measured by the native
 * column or stack on iOS; Android draws the bar in-tree from the toolbar geometry.
 */
export function useBarInset(): number {
  const headerHeight = use(HeaderHeightContext);
  const columnMetrics = useNativeColumnLayoutMetrics();
  const insets = useSafeAreaInsets();
  const toolbar = useToolbarLayout();
  if (Platform.OS === "android") {
    return toolbar.paddingTop + toolbar.height + toolbar.paddingBottom;
  }
  return headerHeight ?? columnMetrics?.safeArea.top ?? insets.top + IOS_NAV_BAR_HEIGHT;
}

/**
 * How far the bar covers the top of the body below it: the bar inset where the body runs under
 * the iOS bar, 0 on Android, where the bar sits above the body in flow.
 */
export function useBarOverlap(): number {
  const barInset = useBarInset();
  return Platform.OS === "android" ? 0 : barInset;
}

export function usePreventHeaderMinimization() {
  const setOptions = useScreenOptionsWriter();
  const duo = isDuoDevice(useDeviceType());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the native bar expanded until the scrolling overlay unmounts
  useLayoutEffect(() => {
    if (!duo || !setOptions) return;
    setOptions({ headerMinimizationDisabled: true });
    return () => setOptions({ headerMinimizationDisabled: false });
  }, [duo, setOptions]);
}

/**
 * The content's top safe area under the AppBar: the height of the iOS bar its column lays content
 * under, glass or solid, and zero on Android, where the bar sits in flow. For manual scroll
 * content insets.
 */
export function useContentTopInset(): number {
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  return Platform.OS === "ios" ? (columnMetrics?.safeArea.top ?? insets.top) : 0;
}

/** `useContentTopInset` for content that must not move as its screen opens. */
export function useSteadyContentTopInset(): number {
  const inset = useContentTopInset();
  const measured = useNativeColumnLayoutMetrics() !== null;
  const [expected] = useState(readMainColumnTop);
  return Platform.OS === "ios" && !measured ? Math.max(inset, expected) : inset;
}

/** The content's bottom safe area on iOS, which a list with manual insets must add itself. */
export function useContentBottomInset(): number {
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  return Platform.OS === "ios" ? (columnMetrics?.safeArea.bottom ?? insets.bottom) : 0;
}

/** How much of the screen's bottom edge an AppBar `search` covers: iOS's bottom search toolbar. */
export function useSearchToolbarInset(search: AppBarSearch | undefined): number {
  const { layout } = useAdaptiveWorkspaceLayout();
  const usesNativeMailSearchToolbar = useNativeMailSearchToolbar();
  return search !== undefined &&
    (search.compactToolbar ?? !layout.usesSplitView) &&
    usesNativeMailSearchToolbar
    ? NATIVE_MAIL_SEARCH_TOOLBAR_CONTENT_INSET
    : 0;
}

/** Where a full-screen list with an AppBar `search` ends: clear of its toolbar and the screen's edge. */
export function useSearchListBottomInset(search: AppBarSearch | undefined): number {
  const insets = useSafeAreaInsets();
  const toolbar = useSearchToolbarInset(search);
  return toolbar + (Platform.OS === "ios" ? 18 : Math.max(insets.bottom, 18) + 18);
}

/** Where a sheet's scrolling content ends: clear of the bottom safe area, with a little room. */
export function useSheetContentBottomInset(): number {
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  return Platform.OS === "ios"
    ? (columnMetrics?.safeArea.bottom ?? insets.bottom) + 8
    : Math.max(insets.bottom, 18) + 18;
}

/** The bottom safe area on Android, where scroll and web views don't inset themselves; 0 on iOS. */
export function useUnadjustedBottomInset(): number {
  const insets = useSafeAreaInsets();
  return Platform.OS === "android" ? insets.bottom : 0;
}
