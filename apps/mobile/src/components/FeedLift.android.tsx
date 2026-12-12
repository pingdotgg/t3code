import { View } from "react-native";
import Animated from "react-native-reanimated";

import type { FeedLiftProps } from "./FeedLift.shared";

/** Raises the feed by `style`, in step with the composer's animated height, and clips what it lifts. */
export function FeedLift(props: FeedLiftProps) {
  return (
    <View style={{ flex: 1, overflow: "hidden" }}>
      <Animated.View style={[{ flex: 1 }, props.style]}>{props.children}</Animated.View>
    </View>
  );
}
