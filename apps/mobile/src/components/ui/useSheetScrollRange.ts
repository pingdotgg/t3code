import { type ComponentProps, type Ref, use, useRef, useState } from "react";
import type {
  NativeScrollEvent,
  NativeSyntheticEvent,
  ScrollView,
  ScrollViewInstance,
} from "react-native";

import { BottomSheetContext } from "./BottomSheetContext";
import { SHEET_SCROLL_NEEDS_RANGE } from "./sheetScrollRange";

type ScrollViewProps = ComponentProps<typeof ScrollView>;
type ScrollEndEvent = NativeSyntheticEvent<NativeScrollEvent>;

/**
 * An Android bottom sheet drags only through its scroll view's nested scroll, which a ScrollView
 * whose content fits never starts. One pixel of range starts it; the list then returns from that
 * pixel, since a drag starting scrolled stops at the top instead of moving the sheet.
 */
export function useSheetScrollRange(props: ScrollViewProps): ScrollViewProps {
  const inBottomSheet = use(BottomSheetContext);
  const [height, setHeight] = useState<number | null>(null);
  const scrollView = useRef<ScrollViewInstance | null>(null);
  if (!SHEET_SCROLL_NEEDS_RANGE || !inBottomSheet) return props;
  const { ref, onLayout, onScrollEndDrag, onMomentumScrollEnd } = props;
  const returnFromAddedPixel = (event: ScrollEndEvent) => {
    const { contentSize, layoutMeasurement } = event.nativeEvent;
    // The added pixel rounds to whole device pixels.
    if (contentSize.height - layoutMeasurement.height < 2) {
      scrollView.current?.scrollTo({ y: 0, animated: false });
    }
  };
  return {
    ...props,
    // Callers such as LegendList scroll through their own ref, so it still gets the instance.
    ref: (instance: ScrollViewInstance | null) => {
      scrollView.current = instance;
      assignRef(ref, instance);
    },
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

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}
