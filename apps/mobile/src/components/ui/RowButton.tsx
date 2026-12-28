import { Pressable } from "react-native";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";

/** The action at the end of a row: plain text, so the row stays the thing you read. */
export function RowButton(props: {
  readonly label: string;
  readonly accessibilityLabel?: string;
  /** The one thing to do next, such as Sign in; the rest stays quiet. */
  readonly primary?: boolean;
  readonly disabled?: boolean;
  /** Left out inside a Menu, which takes the tap. */
  readonly onPress?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      hitSlop={{ left: 12, right: 12 }}
      className={cn("min-h-11 justify-center active:opacity-60", props.disabled && "opacity-45")}
    >
      <AppText
        textRole="footnote"
        numberOfLines={1}
        className={props.primary ? "text-primary-text" : "text-foreground-muted"}
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}
