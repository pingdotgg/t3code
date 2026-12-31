import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** Covers the row's top trailing corner, where the time sits, without moving the row's contents. */
export function ThreadJumpHintBadge(props: { readonly label: string }) {
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute right-3 top-2"
    >
      <View className="min-w-9 items-center rounded-md border border-border-subtle bg-secondary px-1.5 py-0.5">
        <Text className="text-xs tabular-nums text-foreground-muted">{props.label}</Text>
      </View>
    </View>
  );
}
