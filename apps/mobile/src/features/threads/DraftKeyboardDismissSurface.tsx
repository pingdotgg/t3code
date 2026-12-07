import { useRef } from "react";
import {
  Platform,
  type GestureResponderEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";

import { NativeScrollView } from "../../native/NativeScrollViewMarker";

const TAP_SLOP_PX = 8;
const SWIPE_DISMISS_DISTANCE_PX = 24;

export interface DraftKeyboardDismissSurfaceProps {
  readonly hidden?: boolean;
  readonly onDismissKeyboard: () => void;
}

export function shouldDismissKeyboardOnScrollEndDrag(event: {
  readonly contentOffsetY: number;
  readonly velocityY?: number;
}): boolean {
  return event.contentOffsetY <= -SWIPE_DISMISS_DISTANCE_PX && (event.velocityY ?? 0) <= 0;
}

export function DraftKeyboardDismissSurface(props: DraftKeyboardDismissSurfaceProps) {
  const touchStartRef = useRef<{ pageX: number; pageY: number } | null>(null);
  const dismissedDuringTouchRef = useRef(false);

  const handleTouchStart = (event: GestureResponderEvent) => {
    dismissedDuringTouchRef.current = false;
    touchStartRef.current = {
      pageX: event.nativeEvent.pageX,
      pageY: event.nativeEvent.pageY,
    };
  };

  const handleTouchMove = (event: GestureResponderEvent) => {
    const start = touchStartRef.current;
    if (!start) return;
    const deltaX = event.nativeEvent.pageX - start.pageX;
    const deltaY = event.nativeEvent.pageY - start.pageY;
    // Android ScrollView does not fire drag-dismiss events when content does not overflow.
    if (
      Platform.OS === "android" &&
      !dismissedDuringTouchRef.current &&
      deltaY >= SWIPE_DISMISS_DISTANCE_PX &&
      deltaY > Math.abs(deltaX)
    ) {
      dismissedDuringTouchRef.current = true;
      touchStartRef.current = null;
      props.onDismissKeyboard();
      return;
    }
    if (Math.hypot(deltaX, deltaY) > TAP_SLOP_PX) {
      touchStartRef.current = null;
    }
  };

  const handleTouchEnd = () => {
    if (touchStartRef.current && !dismissedDuringTouchRef.current) {
      props.onDismissKeyboard();
    }
    touchStartRef.current = null;
    dismissedDuringTouchRef.current = false;
  };

  const handleTouchCancel = () => {
    touchStartRef.current = null;
    dismissedDuringTouchRef.current = false;
  };

  const handleScrollEndDrag = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (
      shouldDismissKeyboardOnScrollEndDrag({
        contentOffsetY: event.nativeEvent.contentOffset.y,
        velocityY: event.nativeEvent.velocity?.y,
      })
    ) {
      props.onDismissKeyboard();
    }
  };

  return (
    <NativeScrollView
      className={Platform.OS === "android" ? "flex-1 bg-thread-canvas" : "flex-1 bg-screen"}
      contentInsetAdjustmentBehavior="never"
      contentContainerStyle={{ flexGrow: 1 }}
      alwaysBounceVertical
      overScrollMode="always"
      keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      showsHorizontalScrollIndicator={false}
      accessibilityElementsHidden={props.hidden}
      importantForAccessibility={props.hidden ? "no-hide-descendants" : "auto"}
      pointerEvents={props.hidden ? "none" : "auto"}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchCancel}
      onScrollEndDrag={Platform.OS === "ios" ? handleScrollEndDrag : undefined}
    />
  );
}
