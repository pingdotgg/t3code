import { NativeThemeHost } from "./NativeThemeHost.android";
import { Switch as ComposeSwitch } from "@expo/ui/jetpack-compose";
import { Pressable, View } from "react-native";
import type { ThemedSwitchProps } from "./NativeSwitch.types";

import { useControlTheme } from "./useControlTheme";

/** RN Pressable must own touch: Compose-handled switch taps can activate the parent row instead. */
export function NativeSwitch(props: ThemedSwitchProps) {
  const { colors } = useControlTheme();
  const checkedTrack = colors["--color-switch-active-track"];
  const checkedThumb = colors["--color-switch-active-thumb"];
  const uncheckedTrack = colors["--color-switch-inactive-track"];
  const uncheckedThumb = colors["--color-switch-inactive-thumb"];

  return (
    <Pressable
      disabled={props.disabled}
      onPress={() => props.onValueChange?.(!props.value)}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityRole="switch"
      accessibilityState={{ checked: Boolean(props.value), disabled: Boolean(props.disabled) }}
      style={props.style}
      testID={props.testID}
    >
      {/* Disabled keeps its on/off colours and dims like the web switch (opacity-64); Material's disabled defaults vanish on dark surfaces. */}
      <View
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        style={props.disabled ? { opacity: 0.64 } : undefined}
      >
        <NativeThemeHost ignoreSafeAreaKeyboardInsets style={{ width: 52, height: 48 }}>
          <ComposeSwitch
            value={Boolean(props.value)}
            enabled={!props.disabled}
            colors={{
              checkedTrackColor: checkedTrack,
              checkedThumbColor: checkedThumb,
              checkedBorderColor: checkedTrack,
              uncheckedTrackColor: uncheckedTrack,
              uncheckedThumbColor: uncheckedThumb,
              uncheckedBorderColor: uncheckedThumb,
              disabledCheckedTrackColor: checkedTrack,
              disabledCheckedThumbColor: checkedThumb,
              disabledCheckedBorderColor: checkedTrack,
              disabledUncheckedTrackColor: uncheckedTrack,
              disabledUncheckedThumbColor: uncheckedThumb,
              disabledUncheckedBorderColor: uncheckedThumb,
            }}
          />
        </NativeThemeHost>
      </View>
    </Pressable>
  );
}
