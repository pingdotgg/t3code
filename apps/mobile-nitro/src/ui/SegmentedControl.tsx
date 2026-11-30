import { Text, View } from "react-nitro-renderer";

import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";

/** A pill segmented control in the RN app's grouped-card style. */
export function SegmentedControl<Value extends string | number>(props: {
  readonly options: readonly { readonly value: Value; readonly label: string }[];
  readonly selected: Value;
  readonly onSelect: (value: Value) => void;
  readonly compact?: boolean;
}) {
  const theme = useTheme();
  const height = props.compact === true ? 32 : 38;
  return (
    <View
      layout={{ flexDirection: "row", padding: 3, gap: 2 }}
      style={{ background: theme.groupedCard, cornerRadius: (height + 6) / 2 }}
    >
      {props.options.map((option) => {
        const selected = option.value === props.selected;
        return (
          <Pressable
            key={option.value}
            onPress={() => props.onSelect(option.value)}
            layout={{ flex: 1, height, justifyContent: "center", alignItems: "center" }}
            style={{
              background: selected ? theme.card : theme.screenClear,
              cornerRadius: height / 2,
              boxShadow: selected
                ? [{ color: "rgba(0, 0, 0, 0.08)", offsetX: 0, offsetY: 1, blurRadius: 3 }]
                : [],
            }}
          >
            <Text
              fontSize={props.compact === true ? 13 : 15}
              fontWeight={selected ? "semibold" : "regular"}
              color={selected ? theme.foreground : theme.secondary}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
