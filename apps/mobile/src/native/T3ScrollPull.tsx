import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { PropsWithChildren } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { type SharedValue } from "react-native-reanimated";

/** Distances in dp, velocity in dp/ms; `released` is false when the touch was cancelled. */
export type ScrollPullEvent =
  | { readonly distance: number; readonly dx: number; readonly dy: number }
  | { readonly released: boolean; readonly velocity: number };

/** The first finger's window position; `down` marks where it touched. */
export interface ScrollPullFingerEvent {
  readonly x: number;
  readonly y: number;
  readonly down: boolean;
}

export interface T3ScrollPullProps {
  readonly style?: StyleProp<ViewStyle>;
  readonly onPull?: ((event: ScrollPullEvent) => void) | undefined;
  readonly lift?: SharedValue<number>;
  /** Where the native view does not report the swing itself. */
  readonly onFinger?: ((event: ScrollPullFingerEvent) => void) | undefined;
}

/** iOS reads the pull from the feed's own bounce, so the feed's scroll and drag events carry it. */
export const SCROLL_PULL_FEED_EVENTS = ["onScroll", "onScrollBeginDrag", "onScrollEndDrag"];

/** The native view only reports the finger, and the feed's bounce gives the pull. */
export const SCROLL_PULL_SWING_FROM_FEED_TOUCHES = true;

// A build from before the native view still scrolls and pulls, aimed straight up.
const NativeScrollPull = requireOptionalNativeModule("T3ScrollPull")
  ? Animated.createAnimatedComponent(
      requireNativeView<PropsWithChildren<T3ScrollPullProps>>("T3ScrollPull"),
    )
  : null;

export function T3ScrollPull(props: PropsWithChildren<T3ScrollPullProps>) {
  if (!NativeScrollPull) return <View style={props.style}>{props.children}</View>;
  return (
    <NativeScrollPull style={props.style} onFinger={props.onFinger}>
      {props.children}
    </NativeScrollPull>
  );
}
