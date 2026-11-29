import { useEffectEvent, useRef, useState } from "react";
import type { AccessibilityActionEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from "react-native-reanimated";

import { WORKSPACE_PEEK_WIDTH } from "../../lib/layout";

const PEEK_SWIPE_DISTANCE = 14;
const PEEK_SWIPE_VELOCITY = 240;

/**
 * The tappable and swipeable edge of a pane the workspace carousel tucked aside.
 * Sits above adjacent headers so taps or inward swipes anywhere along the edge slide immediately.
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
  const pressed = useSharedValue(0);
  const trigger = useEffectEvent(() => {
    if (triggeredRef.current) return;
    triggeredRef.current = true;
    props.onPress();
  });
  const resetTrigger = useEffectEvent(() => {
    triggeredRef.current = false;
  });

  const [gesture] = useState(() => {
    const pan = Gesture.Pan()
      .activeOffsetX(leading ? 6 : -6)
      .failOffsetX(leading ? -20 : 20)
      .failOffsetY([-28, 28])
      .onBegin(() => {
        pressed.set(1);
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
        pressed.set(0);
        runOnJS(resetTrigger)();
      });

    const tap = Gesture.Tap()
      .maxDistance(16)
      .onBegin(() => {
        pressed.set(1);
      })
      .onEnd((_event, success) => {
        if (success) runOnJS(trigger)();
      })
      .onFinalize(() => {
        pressed.set(0);
      });

    return Gesture.Race(pan, tap);
  });

  const pillAnimatedStyle = useAnimatedStyle(() => ({
    opacity: pressed.value ? 1 : 0.75,
    transform: [{ scaleY: pressed.value ? 1.18 : 1 }],
  }));

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === "activate") {
      props.onPress();
    }
  };

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        accessible
        accessibilityActions={[{ name: "activate" }]}
        accessibilityLabel={props.accessibilityLabel}
        accessibilityRole="button"
        className="absolute inset-y-0 items-center justify-center"
        collapsable={false}
        onAccessibilityAction={handleAccessibilityAction}
        style={[
          {
            width: WORKSPACE_PEEK_WIDTH,
            zIndex: 30,
            elevation: 12,
          },
          leading ? { left: props.offset } : { right: props.offset },
        ]}
      >
        <Animated.View className="h-12 w-1 rounded-full bg-border" style={pillAnimatedStyle} />
      </Animated.View>
    </GestureDetector>
  );
}
