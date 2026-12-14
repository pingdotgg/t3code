import { Pressable, View } from "react-native";

import { SymbolView } from "./AppSymbol";
import { AppText as Text } from "./AppText";
import type { NestedNavigationRowProps } from "./NestedNavigationRow.types";
export type { NestedNavigationRowProps } from "./NestedNavigationRow.types";

/** A row listed under an expanded parent row, indented past the parent's icon. */
export function NestedNavigationRow(props: NestedNavigationRowProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${props.title}, ${props.subtitle}`}
      disabled={props.disabled}
      onPress={props.onPress}
      className="flex-row items-center gap-3 border-t border-border-subtle bg-grouped-card py-3 pr-4 pl-10"
    >
      {props.leading}
      <View className="min-w-0 flex-1">
        <Text className="text-sm font-t3-bold text-foreground">{props.title}</Text>
        <Text className="text-xs text-foreground-muted" ellipsizeMode="middle" numberOfLines={1}>
          {props.subtitle}
        </Text>
      </View>
      <SymbolView
        name="chevron.right"
        size={14}
        tintColorClassName="accent-chevron"
        type="monochrome"
      />
    </Pressable>
  );
}
