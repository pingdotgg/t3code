import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "./AppSymbol";

/** Eye toggle that shows or hides a secret field's typed text. */
export function SecretRevealButton(props: {
  readonly revealed: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      onPress={props.onPress}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={props.revealed ? gt("Hide secret") : gt("Show secret")}
      className="size-[44px] items-center justify-center android:size-[48px]"
    >
      <SymbolView
        name={props.revealed ? "eye.slash" : "eye"}
        size={18}
        tintColorClassName="accent-icon-muted"
      />
    </Pressable>
  );
}
