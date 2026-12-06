import type { ComponentProps } from "react";
import { Platform, ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

export function SheetScrollView(
  props: Omit<ComponentProps<typeof ScrollView>, "contentInsetAdjustmentBehavior">,
) {
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      {...props}
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerStyle={[
        { paddingBottom: Math.max(20, insets.bottom) },
        props.contentContainerStyle,
      ]}
    />
  );
}
