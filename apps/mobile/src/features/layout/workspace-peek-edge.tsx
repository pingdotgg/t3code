import { useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";

import { WORKSPACE_PEEK_WIDTH } from "../../lib/layout";

const PEEK_SWIPE_DISTANCE = 14;
const PEEK_SWIPE_VELOCITY = 240;

/**
 * The tappable and swipeable edge of a pane the workspace carousel tucked aside.
 * Sits above adjacent headers so taps anywhere along the edge slide immediately.
 */
export function WorkspacePeekEdge(props: {
  readonly accessibilityLabel: string;
  readonly edge: "leading" | "trailing";
  /** Distance from the edge, such as the navigation rail's width. */
  readonly offset: number;
  readonly onPress: () => void;
}) {
  const leading = props.edge === "leading";
  const triggeredRef = useRef(false);
  const trigger = useEffectEvent(() => {
    if (triggeredRef.current) return;
    triggeredRef.current = true;
    props.onPress();
  });
  const resetTrigger = useEffectEvent(() => {
    triggeredRef.current = false;
  });

  const [swipeGesture] = useState(() =>
    Gesture.Pan()
      .activeOffsetX(leading ? [6, 999] : [-999, -6])
      .failOffsetY([-28, 28])
      .onBegin(() => {
        runOnJS(resetTrigger)();
      })
      .onUpdate((event) => {
        const inward = leading ? event.translationX : -event.translationX;
        const velocity = leading ? event.velocityX : -event.velocityX;
        if (inward >= PEEK_SWIPE_DISTANCE || velocity >= PEEK_SWIPE_VELOCITY) {
          runOnJS(trigger)();
        }
      })
      .onFinalize(() => {
        runOnJS(resetTrigger)();
      }),
  );

  return (
    <GestureDetector gesture={swipeGesture}>
      <Pressable
        accessibilityLabel={props.accessibilityLabel}
        accessibilityRole="button"
        className="absolute inset-y-0 items-center justify-center"
        onPress={props.onPress}
        style={({ pressed }) => [
          {
            width: WORKSPACE_PEEK_WIDTH,
            zIndex: 20,
            elevation: 12,
            opacity: pressed ? 0.65 : 1,
          },
          leading ? { left: props.offset } : { right: props.offset },
        ]}
      >
        <View className="h-12 w-1 rounded-full bg-border" />
      </Pressable>
    </GestureDetector>
  );
}
