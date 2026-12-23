import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "./AppText";
import { IconButton } from "./IconButton";
import type { NumberFieldProps } from "./NumberField.types";

export function NumberField(props: NumberFieldProps) {
  const gt = useGT();
  const step = props.step ?? 1;
  const shown = `${props.value}${props.unit ?? ""}`;
  const adjust = (amount: number) => {
    if (props.disabled) return;
    const next = Math.max(props.min, Math.min(props.max, props.value + amount));
    if (next !== props.value) props.onValueChange(next);
  };

  return (
    <View className="shrink-0 flex-row items-center">
      <View
        pointerEvents="none"
        className="absolute inset-x-0 rounded-full bg-subtle"
        style={{ height: 32 }}
      />
      <IconButton
        icon="minus"
        accessibilityLabel={gt`Decrease ${{ label: props.label }}`}
        disabled={props.disabled || props.value <= props.min}
        onPress={() => adjust(-step)}
      />
      <AppText
        textRole="body"
        className={props.unit ? "min-w-10 text-center" : "min-w-8 text-center"}
        style={{ fontVariant: ["tabular-nums"] }}
        accessibilityLabel={gt`${{ label: props.label }}: ${{ value: props.formatValue?.(props.value) ?? shown }}`}
        accessibilityLiveRegion="polite"
      >
        {shown}
      </AppText>
      <IconButton
        icon="plus"
        accessibilityLabel={gt`Increase ${{ label: props.label }}`}
        disabled={props.disabled || props.value >= props.max}
        onPress={() => adjust(step)}
      />
    </View>
  );
}
