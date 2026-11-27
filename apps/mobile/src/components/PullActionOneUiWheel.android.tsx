import { requireNativeView } from "expo";
import { processColor, type ViewProps } from "react-native";
import Animated, { interpolate, useAnimatedProps, useAnimatedStyle } from "react-native-reanimated";

import { androidWorkspaceNavigationColors } from "../features/layout/workspace/android-workspace-navigation-colors";
import {
  FLOATING_TABS,
  floatingTabsMetrics,
} from "../features/layout/workspace/floating-workspace-tabs";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { PULL_THRESHOLD as THRESHOLD } from "./pull-action-wheel";
import { pullStage, useTonePalette, type PullActionWheelState } from "./PullActionWheel";
import { useAndroidControlSizing } from "./ui/useAndroidControlSizing";

interface NativePullWheelProps extends ViewProps {
  readonly icons: readonly string[];
  readonly enabledMask: number;
  readonly toneColors: readonly number[];
  readonly onToneColors: readonly number[];
  readonly containerColor: number;
  readonly indicatorColor: number;
  readonly selectedColor: number;
  readonly unselectedColor: number;
  readonly iconScale: number;
  readonly stage?: number;
  readonly selected?: number;
  readonly armed?: boolean;
}

const NativePullWheel = Animated.createAnimatedComponent(
  requireNativeView<NativePullWheelProps>("T3PullWheel"),
);

function nativeColor(value: string) {
  const color = processColor(value);
  return typeof color === "number" ? color : 0;
}

export function PullActionOneUiWheel(props: {
  readonly wheel: PullActionWheelState;
  readonly bottom: number;
  readonly screenColor: string;
}) {
  const { actions, distance, armedAt, selected } = props.wheel;
  const { themeVariables } = useAppearancePreferences();
  const { scale, fabSize } = useAndroidControlSizing();
  const palette = useTonePalette(props.screenColor);
  const colors = androidWorkspaceNavigationColors(themeVariables, false, true);
  const metrics = floatingTabsMetrics(actions.length, scale, fabSize);
  const appearStyle = useAnimatedStyle(() => {
    const value = distance.get();
    return {
      opacity: interpolate(value, [THRESHOLD * 0.15, THRESHOLD * 0.35], [0, 1], "clamp"),
      transform: [{ translateY: interpolate(value, [0, THRESHOLD], [20, 0], "clamp") }],
    };
  });
  const pullProps = useAnimatedProps(() => ({
    stage: pullStage(distance.get()),
    selected: selected.get(),
    armed: armedAt.get() !== null,
  }));

  return (
    <Animated.View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      className="absolute inset-x-0 items-center"
      style={[{ bottom: props.bottom - FLOATING_TABS.shadow }, appearStyle]}
    >
      <NativePullWheel
        icons={actions.map((action) =>
          typeof action.icon === "string" ? action.icon : action.icon.ios,
        )}
        enabledMask={actions.reduce(
          (mask, action, index) => (action.enabled ? mask | (1 << index) : mask),
          0,
        )}
        toneColors={actions.map((action) => nativeColor(palette.tone[action.tone]))}
        onToneColors={actions.map((action) => nativeColor(palette.onFill[action.tone]))}
        containerColor={nativeColor(colors.containerColor)}
        indicatorColor={nativeColor(colors.indicatorColor)}
        selectedColor={nativeColor(colors.selectedColor)}
        unselectedColor={nativeColor(colors.unselectedColor)}
        iconScale={scale}
        animatedProps={pullProps}
        style={{
          width: metrics.pill + 2 * FLOATING_TABS.shadow,
          height: metrics.height + 2 * FLOATING_TABS.shadow,
        }}
      />
    </Animated.View>
  );
}
