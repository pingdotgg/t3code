import { requireNativeView } from "expo";
import type { PropsWithChildren } from "react";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";

import { PULL_THRESHOLD, STRETCH_PULL_TRAVEL } from "@t3tools/client-runtime/pull-action-wheel";
import type { T3ScrollPullProps } from "./T3ScrollPull";

export type { ScrollPullEvent } from "./T3ScrollPull";

export const SCROLL_PULL_DISTANCE_SCALE = PULL_THRESHOLD / STRETCH_PULL_TRAVEL;

const NativeScrollPull = Animated.createAnimatedComponent(
  requireNativeView<PropsWithChildren<T3ScrollPullProps>>("T3ScrollPull"),
);

export function T3ScrollPull(props: PropsWithChildren<T3ScrollPullProps>) {
  const still = useSharedValue(0);
  const lift = props.lift ?? still;
  const liftStyle = useAnimatedStyle(() => ({ transform: [{ translateY: -lift.get() }] }));
  return (
    <NativeScrollPull style={props.style} onPull={props.onPull}>
      <Animated.View style={[{ flex: 1 }, liftStyle]}>{props.children}</Animated.View>
    </NativeScrollPull>
  );
}
