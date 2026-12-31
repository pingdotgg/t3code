import { LinearProgressIndicator } from "@expo/ui/jetpack-compose";
import { fillMaxWidth } from "@expo/ui/jetpack-compose/modifiers";
import { View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { NativeThemeHost } from "./NativeThemeHost.android";
import { useSurfaceVisible } from "./SurfaceVisibility";
import { useControlTheme } from "./useControlTheme";
import { resolveProgress, type ProgressProps } from "./Progress.types";

export function Progress(props: ProgressProps) {
  const progress = resolveProgress(props);
  const reducedMotion = useReducedMotion();
  const visible = useSurfaceVisible();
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
      accessibilityState={{ busy: progress === undefined }}
    >
      {reducedMotion && progress === undefined ? (
        <View className="h-1 rounded-full bg-primary/30" />
      ) : (
        <View importantForAccessibility="no-hide-descendants">
          <NativeThemeHost matchContents={{ vertical: true }} style={{ width: "100%" }}>
            <LinearProgressIndicator
              // A fixed value stops the hidden bar's loop without changing its size.
              progress={progress?.fraction ?? (visible ? undefined : 0)}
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
