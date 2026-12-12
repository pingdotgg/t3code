import type { ReactNode } from "react";
import { Platform, type PressableProps, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { ListRowLayout } from "./ListRowLayout";
import { RadioIndicator } from "./RadioIndicator";
import { RowPressable } from "./RowPressable";

export function ListChoiceRow(props: {
  readonly label: string;
  readonly leading?: ReactNode;
  readonly description?: string;
  readonly meta?: ReactNode;
  readonly selected: boolean;
  /** Several rows can be selected at once. */
  readonly multiple?: boolean;
  readonly separated?: boolean;
  readonly disabled?: boolean;
  /** Drawn as disabled while it can still be pressed. */
  readonly dimmed?: boolean;
  readonly onPress: () => void;
  /** A wrapping `Menu` installs these to open on long press. */
  readonly onLongPress?: PressableProps["onLongPress"];
  readonly onTouchStart?: PressableProps["onTouchStart"];
  readonly accessibilityActions?: PressableProps["accessibilityActions"];
  readonly onAccessibilityAction?: PressableProps["onAccessibilityAction"];
}) {
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  return (
    <RowPressable
      accessibilityRole={props.multiple ? "checkbox" : "radio"}
      accessibilityLabel={props.label}
      accessibilityHint={props.description}
      accessibilityState={{ checked: props.selected, disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      onTouchStart={props.onTouchStart}
      accessibilityActions={props.accessibilityActions}
      onAccessibilityAction={props.onAccessibilityAction}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      // Like UIKit and Material lists, only the checkmark or radio marks the selected row.
      className={cn("bg-grouped-card", props.separated && "border-t border-border-subtle")}
    >
      <ListRowLayout
        label={props.label}
        leading={props.leading}
        description={props.description}
        meta={props.meta}
        disabled={props.disabled || props.dimmed}
        accessory={
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="size-6 items-center justify-center"
          >
            {Platform.OS === "android" && !props.multiple ? (
              <RadioIndicator selected={props.selected} />
            ) : props.selected ? (
              <SymbolView
                name="checkmark"
                size={18}
                tintColorClassName="accent-primary-text"
                type="monochrome"
                weight="semibold"
              />
            ) : null}
          </View>
        }
      />
    </RowPressable>
  );
}
