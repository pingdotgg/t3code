import type { ReactNode } from "react";
import { Platform, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { cn } from "../../lib/cn";
import { type AppSymbolName, SymbolView } from "./AppSymbol";
import { ListRowLayout } from "./ListRowLayout";
import { RadioIndicator } from "./RadioIndicator";
import { RowPressable } from "./RowPressable";

export function ListChoiceRow(props: {
  readonly label: string;
  readonly icon?: AppSymbolName;
  readonly leading?: ReactNode;
  readonly description?: string;
  readonly problem?: string | undefined;
  readonly detail?: string;
  /** Keeps the line under the label from wrapping. */
  readonly oneLine?: boolean;
  readonly meta?: ReactNode;
  readonly selected: boolean;
  /** Several rows can be selected at once. */
  readonly multiple?: boolean;
  readonly separated?: boolean;
  readonly disabled?: boolean;
  /** Drawn as disabled while it can still be pressed. */
  readonly dimmed?: boolean;
  readonly onPress: () => void;
}) {
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  return (
    <RowPressable
      accessibilityRole={props.multiple ? "checkbox" : "radio"}
      accessibilityLabel={props.label}
      accessibilityHint={[props.problem, props.detail, props.description]
        .filter(Boolean)
        .join(", ")}
      accessibilityState={{ checked: props.selected, disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      // Like UIKit and Material lists, only the checkmark or radio marks the selected row.
      className={cn("bg-grouped-card", props.separated && "border-t border-border-subtle")}
    >
      <ListRowLayout
        label={props.label}
        {...(props.icon === undefined ? {} : { icon: props.icon })}
        leading={props.leading}
        description={props.description}
        problem={props.problem}
        {...(props.detail === undefined ? {} : { detail: props.detail })}
        {...(props.oneLine === undefined ? {} : { oneLine: props.oneLine })}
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
