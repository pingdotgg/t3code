import { type RefObject, use, useState } from "react";
import { type LayoutChangeEvent, Platform, type ScrollViewInstance } from "react-native";

import { BottomSheetContext } from "./BottomSheetContext";

type ScrollEndEvent = {
  readonly nativeEvent: {
    readonly contentSize: { readonly height: number };
    readonly layoutMeasurement: { readonly height: number };
  };
};

/**
 * An Android bottom sheet drags only through its scroll view's nested scroll, which a ScrollView
 * whose content fits never starts. One pixel of range starts it; the list then returns from that
 * pixel, since a drag starting scrolled stops at the top instead of moving the sheet.
 */
export function useSheetScrollRange(ref: RefObject<ScrollViewInstance | null>): {
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly onScrollEnd?: (event: ScrollEndEvent) => void;
  readonly minContentHeight?: number;
} {
  const inBottomSheet = use(BottomSheetContext);
  const [height, setHeight] = useState<number | null>(null);
  if (Platform.OS !== "android" || !inBottomSheet) return {};
  return {
    onLayout: (event) => setHeight(event.nativeEvent.layout.height),
    onScrollEnd: (event) => {
      const { contentSize, layoutMeasurement } = event.nativeEvent;
      // The added pixel rounds to whole device pixels.
      if (contentSize.height - layoutMeasurement.height < 2) {
        ref.current?.scrollTo({ y: 0, animated: false });
      }
    },
    minContentHeight: height === null ? undefined : height + 1,
  };
}
