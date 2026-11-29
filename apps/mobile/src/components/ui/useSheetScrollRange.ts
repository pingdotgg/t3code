import { type ComponentProps, type RefObject, use, useRef, useState } from "react";
import {
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  type ScrollView,
  type ScrollViewInstance,
} from "react-native";

import { BottomSheetContext } from "./BottomSheetContext";

type ScrollViewProps = Omit<ComponentProps<typeof ScrollView>, "ref">;
type ScrollEndEvent = NativeSyntheticEvent<NativeScrollEvent>;

/**
 * An Android bottom sheet drags only through its scroll view's nested scroll, which a ScrollView
 * whose content fits never starts. One pixel of range starts it; the list then returns from that
 * pixel, since a drag starting scrolled stops at the top instead of moving the sheet.
 */
export function useSheetScrollRange(
  props: ScrollViewProps,
): ScrollViewProps & { readonly ref?: RefObject<ScrollViewInstance | null> } {
  const inBottomSheet = use(BottomSheetContext);
  const [height, setHeight] = useState<number | null>(null);
  const scrollView = useRef<ScrollViewInstance | null>(null);
  if (Platform.OS !== "android" || !inBottomSheet) return props;
  const { onLayout, onScrollEndDrag, onMomentumScrollEnd } = props;
  const returnFromAddedPixel = (event: ScrollEndEvent) => {
    const { contentSize, layoutMeasurement } = event.nativeEvent;
    // The added pixel rounds to whole device pixels.
    if (contentSize.height - layoutMeasurement.height < 2) {
      scrollView.current?.scrollTo({ y: 0, animated: false });
    }
  };
  return {
    ...props,
    ref: scrollView,
    onLayout: (event) => {
      setHeight(event.nativeEvent.layout.height);
      onLayout?.(event);
    },
    onScrollEndDrag: (event) => {
      returnFromAddedPixel(event);
      onScrollEndDrag?.(event);
    },
    onMomentumScrollEnd: (event) => {
      returnFromAddedPixel(event);
      onMomentumScrollEnd?.(event);
    },
    contentContainerStyle: [
      props.contentContainerStyle,
      height === null ? undefined : { minHeight: height + 1 },
    ],
  };
}
