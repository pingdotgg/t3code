import { LinearProgressIndicator } from "@expo/ui/jetpack-compose";
import { fillMaxWidth } from "@expo/ui/jetpack-compose/modifiers";
import { useEffect, useState } from "react";
import { Animated, useAnimatedValue, View } from "react-native";
import { NativeThemeHost } from "./NativeThemeHost.android";
import { useControlTheme } from "./useControlTheme";
import { resolveProgress, type ProgressProps } from "./Progress.types";
import { useAndroidLoadingAnimationActive } from "./androidLoadingAnimation";
import {
  ANDROID_SPINNER_STEPS,
  readAndroidSpinnerStep,
  subscribeAndroidSpinnerStep,
} from "./androidLoadingSteps";

const INDETERMINATE_THUMB_FRACTION = 0.35;

function SteppedIndeterminateBar({ color, trackColor }: { color: string; trackColor: string }) {
  const animate = useAndroidLoadingAnimationActive();
  const [trackWidth, setTrackWidth] = useState(0);
  const step = useAnimatedValue(0, { useNativeDriver: true });
  const shouldTick = animate && trackWidth > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances the native bar translation on the shared stepped timer while visible and active, and unsubscribes on cleanup
  useEffect(() => {
    if (!shouldTick) return;
    step.setValue(readAndroidSpinnerStep());
    return subscribeAndroidSpinnerStep((nextStep) => step.setValue(nextStep));
  }, [shouldTick, step]);

  if (!animate) {
    return <View className="h-1 rounded-full bg-primary/30" />;
  }

  const thumbWidth = trackWidth * INDETERMINATE_THUMB_FRACTION;
  const translateX = step.interpolate({
    inputRange: [0, ANDROID_SPINNER_STEPS - 1],
    outputRange: [-thumbWidth, trackWidth],
  });

  return (
    <View
      className="h-1 w-full overflow-hidden rounded-full"
      style={{ backgroundColor: trackColor }}
      onLayout={(event) => {
        const width = event.nativeEvent.layout.width;
        if (width !== trackWidth) setTrackWidth(width);
      }}
    >
      {trackWidth > 0 ? (
        <Animated.View
          className="h-1 rounded-full"
          style={{
            width: thumbWidth,
            backgroundColor: color,
            transform: [{ translateX }],
          }}
        />
      ) : null}
    </View>
  );
}

export function Progress(props: ProgressProps) {
  const progress = resolveProgress(props);
  const indeterminate = progress === undefined;
  const { colors } = useControlTheme();
  return (
    <View
      className={props.className}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={props.label}
      accessibilityValue={
        progress === undefined ? undefined : { min: 0, max: 100, now: progress.now }
      }
      accessibilityState={{ busy: indeterminate }}
    >
      {indeterminate ? (
        <View importantForAccessibility="no-hide-descendants">
          <SteppedIndeterminateBar
            color={colors["--color-primary"]}
            trackColor={colors["--color-subtle"]}
          />
        </View>
      ) : (
        <View importantForAccessibility="no-hide-descendants">
          <NativeThemeHost matchContents={{ vertical: true }} style={{ width: "100%" }}>
            <LinearProgressIndicator
              progress={progress.fraction}
              color={colors["--color-primary"]}
              trackColor={colors["--color-subtle"]}
              modifiers={[fillMaxWidth()]}
            />
          </NativeThemeHost>
        </View>
      )}
    </View>
  );
}
