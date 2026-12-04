import { BlurView } from "expo-blur";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform, Pressable, StyleSheet } from "react-native";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export function ModelSwitcherBackdrop(props: { readonly onDismiss: () => void }) {
  const { themeAppearance } = useAppearancePreferences();
  const [canBlur, setCanBlur] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the system transparency preference while the overlay is mounted
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let live = true;
    let changed = false;
    const listener = AccessibilityInfo.addEventListener("reduceTransparencyChanged", (reduce) => {
      changed = true;
      setCanBlur(!reduce);
    });
    void AccessibilityInfo.isReduceTransparencyEnabled().then(
      (reduce) => {
        if (live && !changed) setCanBlur(!reduce);
      },
      () => undefined,
    );
    return () => {
      live = false;
      listener.remove();
    };
  }, []);

  return (
    <Pressable
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute inset-0 bg-backdrop"
      onPress={props.onDismiss}
    >
      {canBlur ? (
        <BlurView
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          intensity={30}
          tint={themeAppearance}
        />
      ) : null}
    </Pressable>
  );
}
