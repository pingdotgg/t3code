import { useState } from "react";
import { Platform, useWindowDimensions } from "react-native";

import { formSheetDetents } from "../../native/sheet-surface";

// The native sheet bar (grabber and title row) sits over the list's top inset.
const SHEET_BAR_HEIGHT = 64;
const MAX_FIT_DETENT = 0.9;

/**
 * iOS can't size a form sheet to a list inside the workspace stack, so the list reports its content
 * height and the sheet takes just that much; longer lists keep the given detents and scroll.
 */
export function useContentFitSheetDetents(initialDetent: number) {
  const { height: windowHeight } = useWindowDimensions();
  const [contentHeight, setContentHeight] = useState<number | null>(null);
  const fit =
    contentHeight === null || windowHeight <= 0
      ? null
      : (contentHeight + SHEET_BAR_HEIGHT) / windowHeight;
  const sheetAllowedDetents =
    Platform.OS !== "ios" || fit === null || fit > MAX_FIT_DETENT
      ? formSheetDetents(initialDetent)
      : [Math.max(fit, 0.2)];
  return {
    options: Platform.OS === "ios" ? { sheetAllowedDetents } : undefined,
    onContentSizeChange: (_width: number, height: number) => setContentHeight(height),
  };
}
