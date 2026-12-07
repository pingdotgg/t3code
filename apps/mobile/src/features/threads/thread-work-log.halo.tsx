// Halo's work-log row additions. thread-work-log.tsx keeps only the hook-ups, so the daily
// upstream sync rarely conflicts there. Keep this module free of imports from thread-work-log.
import { useGT } from "gt-react-native";
import { type ColorValue, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export function HaloCopyErrorButton(props: {
  readonly iconColor: ColorValue;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Copy error`}
      hitSlop={10}
      onPress={props.onPress}
      className="size-7 items-center justify-center rounded-md active:bg-subtle"
    >
      <SymbolView name="doc.on.doc" size={13} tintColor={props.iconColor} type="monochrome" />
    </Pressable>
  );
}

/** The copy button under an expanded tool row's details. */
export function HaloCopyOutputButton(props: {
  readonly copied: boolean;
  readonly disabled: boolean;
  readonly iconColor: ColorValue;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <View className="mt-1.5 flex-row justify-end">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.copied ? gt`Copied` : gt`Copy output`}
        accessibilityState={{ disabled: props.disabled }}
        disabled={props.disabled}
        hitSlop={8}
        onPress={props.onPress}
        className={cn(
          "flex-row items-center gap-1 rounded-md px-2 py-1 active:bg-subtle",
          props.disabled && "opacity-40",
        )}
      >
        <SymbolView
          name={props.copied ? "checkmark" : "doc.on.doc"}
          size={12}
          tintColor={props.iconColor}
          type="monochrome"
        />
        <Text className="text-xs font-t3-medium text-foreground-muted">
          {props.copied ? gt`Copied` : gt`Copy`}
        </Text>
      </Pressable>
    </View>
  );
}
