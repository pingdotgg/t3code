import { use, useState } from "react";
import { type LayoutChangeEvent, Platform } from "react-native";

import { BottomSheetContext } from "./BottomSheetContext";

/**
 * Android's ScrollView starts no nested scroll while its content fits, and a Material bottom sheet
 * leaves drags over its scroll view to that nested scroll, so short content in a detent sheet
 * neither scrolls nor moves the sheet. One pixel of range keeps the drag. Not for `androidFit`
 * sheets, whose scroll view takes its content's height.
 */
export function useSheetScrollRange(): {
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly minContentHeight?: number;
} {
  const inBottomSheet = use(BottomSheetContext);
  const [height, setHeight] = useState<number | null>(null);
  if (Platform.OS !== "android" || !inBottomSheet) return {};
  return {
    onLayout: (event) => setHeight(event.nativeEvent.layout.height),
    minContentHeight: height === null ? undefined : height + 1,
  };
}
