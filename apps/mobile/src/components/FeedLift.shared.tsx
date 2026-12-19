import type { ReactNode } from "react";
import type { useAnimatedStyle } from "react-native-reanimated";

export type FeedLiftProps = {
  readonly style: ReturnType<typeof useAnimatedStyle>;
  readonly children: ReactNode;
};

/** Leaves the feed as it is; Android raises it with the composer's growing editor. */
export function FeedLift(props: FeedLiftProps) {
  return <>{props.children}</>;
}
