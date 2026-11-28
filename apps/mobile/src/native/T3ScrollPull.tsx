import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { PropsWithChildren } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { type SharedValue } from "react-native-reanimated";

/** Distances in pt or dp, velocity per ms; `released` is false when the touch was cancelled. */
export type ScrollPullEvent =
  | { readonly distance: number; readonly dx: number; readonly dy: number }
  | { readonly released: boolean; readonly velocity: number };

export interface T3ScrollPullProps {
  readonly style?: StyleProp<ViewStyle>;
  readonly onPull?: ((event: ScrollPullEvent) => void) | undefined;
  readonly lift?: SharedValue<number>;
}

export const SCROLL_PULL_DISTANCE_SCALE = 1;

const NativeScrollPull = requireOptionalNativeModule("T3ScrollPull")
  ? Animated.createAnimatedComponent(
      requireNativeView<PropsWithChildren<T3ScrollPullProps>>("T3ScrollPull"),
    )
  : null;

export function T3ScrollPull(props: PropsWithChildren<T3ScrollPullProps>) {
  if (!NativeScrollPull) return <View style={props.style}>{props.children}</View>;
  return (
    <NativeScrollPull style={props.style} onPull={props.onPull}>
      {props.children}
    </NativeScrollPull>
  );
}
