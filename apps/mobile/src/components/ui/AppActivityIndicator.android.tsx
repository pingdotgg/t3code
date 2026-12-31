import { useEffect } from "react";
import {
  Animated,
  type ActivityIndicatorProps,
  type ColorValue,
  StyleSheet,
  useAnimatedValue,
  View,
} from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useResolveClassNames, withUniwind } from "uniwind";

import { useAndroidLoadingAnimationActive } from "./androidLoadingAnimation";
import {
  ANDROID_SPINNER_STEPS,
  readAndroidSpinnerStep,
  subscribeAndroidSpinnerStep,
} from "./androidLoadingSteps";

const VIEWBOX_SIZE = 24;
const CENTER = VIEWBOX_SIZE / 2;
const RADIUS = 9;
const STROKE_WIDTH = 2.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const ARC_DASH_ARRAY = `${CIRCUMFERENCE * 0.72} ${CIRCUMFERENCE}`;

function SteppedSpinnerGraphic({
  diameter,
  color,
}: {
  readonly diameter: number;
  readonly color: ColorValue | undefined;
}) {
  const shouldAnimate = useAndroidLoadingAnimationActive();
  // Native from creation, so each step updates rotation without a React render
  // while avoiding per-vsync Compose morphing redraws.
  const step = useAnimatedValue(0, { useNativeDriver: true });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances the native rotation value on the shared stepped timer while visible and active, and unsubscribes on cleanup
  useEffect(() => {
    if (!shouldAnimate) return;
    step.setValue(readAndroidSpinnerStep());
    return subscribeAndroidSpinnerStep((nextStep) => step.setValue(nextStep));
  }, [shouldAnimate, step]);

  const rotate = step.interpolate({
    inputRange: [0, ANDROID_SPINNER_STEPS],
    outputRange: ["0deg", "360deg"],
  });

  // Transform the wrapping Animated.View rather than Svg: react-native-svg pivots transforms around (0, 0).
  return (
    <Animated.View style={{ width: diameter, height: diameter, transform: [{ rotate }] }}>
      <Svg width={diameter} height={diameter} viewBox={`0 0 ${VIEWBOX_SIZE} ${VIEWBOX_SIZE}`}>
        <Circle
          cx={CENTER}
          cy={CENTER}
          r={RADIUS}
          fill="none"
          stroke={color}
          strokeOpacity={0.2}
          strokeWidth={STROKE_WIDTH}
        />
        <Circle
          cx={CENTER}
          cy={CENTER}
          r={RADIUS}
          fill="none"
          stroke={color}
          strokeDasharray={ARC_DASH_ARRAY}
          strokeLinecap="round"
          strokeWidth={STROKE_WIDTH}
        />
      </Svg>
    </Animated.View>
  );
}

function AndroidActivityIndicator({
  animating = true,
  color,
  colorClassName: _colorClassName,
  className: _className,
  hidesWhenStopped: _hidesWhenStopped,
  size = "small",
  style,
  ...viewProps
}: ActivityIndicatorProps) {
  const { color: primaryColor } = useResolveClassNames("text-primary");
  const diameter = typeof size === "number" ? size : size === "large" ? 48 : 20;

  return (
    <View
      accessible={animating}
      accessibilityRole="progressbar"
      accessibilityState={{ busy: animating }}
      {...viewProps}
      style={[styles.container, style]}
    >
      <View
        pointerEvents="none"
        importantForAccessibility="no-hide-descendants"
        style={{ width: diameter, height: diameter }}
      >
        {animating ? (
          <SteppedSpinnerGraphic diameter={diameter} color={color ?? primaryColor} />
        ) : null}
      </View>
    </View>
  );
}

export const AppActivityIndicator = withUniwind(AndroidActivityIndicator);

const styles = StyleSheet.create({
  container: { alignItems: "center", justifyContent: "center" },
});
