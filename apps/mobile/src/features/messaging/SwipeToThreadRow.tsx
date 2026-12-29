import * as Haptics from "expo-haptics";
import type { ReactNode } from "react";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";

/**
 * Touches starting closer than this to the screen's left edge belong to the navigation drawer /
 * back gesture, never to a message swipe.
 */
const LEFT_EDGE_GUARD_PX = 36;
const TRIGGER_DISTANCE_PX = 52;
const MAX_PULL_PX = 68;

/**
 * Left-to-right swipe on a Ping message row to open its thread (in DMs and channels).
 * Shows a subtle reply-arrow hint while dragging and stays clear of the left screen edge.
 */
export function SwipeToThreadRow(props: {
  readonly enabled: boolean;
  readonly onSwipeToThread: () => void;
  readonly children: ReactNode;
}) {
  // The gesture's worklets copy what they close over: this callback, never the row in `props`.
  const { enabled, onSwipeToThread } = props;
  const translateX = useSharedValue(0);
  const eligible = useSharedValue(false);
  const triggered = useSharedValue(false);

  const fireHaptic = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
  };

  // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is a gesture factory, not a React component.
  const pan = Gesture.Pan()
    .enabled(enabled)
    .activeOffsetX(16)
    .failOffsetX(-12)
    .failOffsetY([-12, 12])
    .onTouchesDown((event) => {
      const first = event.allTouches[0];
      eligible.value = first !== undefined && first.absoluteX >= LEFT_EDGE_GUARD_PX;
      triggered.value = false;
    })
    .onUpdate((event) => {
      if (!eligible.value) return;
      const next = Math.max(0, Math.min(MAX_PULL_PX, event.translationX * 0.65));
      translateX.value = next;
      if (next >= TRIGGER_DISTANCE_PX && !triggered.value) {
        triggered.value = true;
        runOnJS(fireHaptic)();
      } else if (next < TRIGGER_DISTANCE_PX * 0.8 && triggered.value) {
        triggered.value = false;
      }
    })
    .onEnd(() => {
      const shouldOpen = eligible.value && triggered.value;
      eligible.value = false;
      triggered.value = false;
      translateX.value = withSpring(0, { damping: 20, stiffness: 260 });
      if (shouldOpen) runOnJS(onSwipeToThread)();
    })
    .onFinalize(() => {
      eligible.value = false;
      triggered.value = false;
      translateX.value = withSpring(0, { damping: 20, stiffness: 260 });
    });

  const rowStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const hintStyle = useAnimatedStyle(() => ({
    opacity: interpolate(translateX.value, [8, TRIGGER_DISTANCE_PX], [0, 1], "clamp"),
    transform: [
      {
        scale: interpolate(translateX.value, [8, TRIGGER_DISTANCE_PX], [0.7, 1], "clamp"),
      },
    ],
  }));

  if (!enabled) return props.children;

  return (
    <GestureDetector gesture={pan}>
      <View className="relative overflow-hidden">
        <Animated.View
          pointerEvents="none"
          style={hintStyle}
          className="absolute bottom-0 left-3 top-0 items-center justify-center"
        >
          <View className="h-7 w-7 items-center justify-center rounded-full bg-subtle">
            <SymbolView
              name="arrowshape.turn.up.left"
              size={14}
              tintColorClassName="accent-primary"
            />
          </View>
        </Animated.View>
        <Animated.View style={rowStyle}>{props.children}</Animated.View>
      </View>
    </GestureDetector>
  );
}
