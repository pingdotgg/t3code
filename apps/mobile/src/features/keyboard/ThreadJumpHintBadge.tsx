import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** Floats over a row's trailing edge, so it fits every row layout without moving its contents. */
export function ThreadJumpHintBadge(props: { readonly label: string }) {
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute inset-y-0 right-3 justify-center"
    >
      <View className="rounded-md border border-border-subtle bg-secondary px-1.5 py-0.5">
        <Text className="font-mono text-xs tabular-nums text-foreground-muted">{props.label}</Text>
      </View>
    </View>
  );
}
