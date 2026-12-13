import type { ComponentProps } from "react";
import { Platform, View } from "react-native";

import { useResolveClassNames } from "uniwind";
import { ANDROID_SHAPE } from "../../lib/designTokens";
import { SymbolView } from "./AppSymbol";
import { ListRowLayout, type ListRowContentProps } from "./ListRowLayout";
import { RadioIndicator } from "./RadioIndicator";
import { RowPressable } from "./RowPressable";

export function ListRow(
  props: ListRowContentProps &
    Pick<ComponentProps<typeof RowPressable>, "accessibilityActions" | "onAccessibilityAction"> & {
      readonly onPress: () => void;
      readonly plain?: boolean;
      /** Marks the row as the chosen option while it still navigates. */
      readonly selected?: boolean;
      /** A row that expands in place shows a disclosure instead of a navigation chevron. */
      readonly disclosure?: "navigation" | "expand" | "none";
      readonly expanded?: boolean;
    },
) {
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const disclosure = props.disclosure ?? "navigation";
  const showSelected = disclosure !== "none" && props.selected !== undefined;
  // Material lists omit trailing chevrons on pure navigation rows; keep expand disclosures.
  const showDisclosureIcon =
    disclosure === "expand" || (disclosure === "navigation" && Platform.OS !== "android");
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={[props.label, props.description, props.detail].filter(Boolean).join(", ")}
      accessibilityActions={props.accessibilityActions}
      onAccessibilityAction={props.onAccessibilityAction}
      accessibilityState={{
        disabled: Boolean(props.disabled),
        ...(props.selected === undefined ? {} : { checked: props.selected }),
        ...(disclosure === "expand" ? { expanded: Boolean(props.expanded) } : {}),
      }}
      disabled={props.disabled}
      onPress={props.onPress}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className={
        props.plain ? (Platform.OS === "android" ? undefined : "rounded-xl") : "bg-grouped-card"
      }
      style={
        props.plain && Platform.OS === "android"
          ? { borderRadius: ANDROID_SHAPE.medium }
          : undefined
      }
    >
      <ListRowLayout
        {...props}
        accessory={
          !showSelected && !showDisclosureIcon ? undefined : (
            <View className="flex-row items-center gap-3">
              {showSelected ? (
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  className="size-6 items-center justify-center"
                >
                  {Platform.OS === "android" ? (
                    <RadioIndicator selected={props.selected!} />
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
              ) : null}
              {showDisclosureIcon ? (
                <SymbolView
                  name={
                    disclosure === "expand"
                      ? props.expanded
                        ? "chevron.up"
                        : "chevron.down"
                      : "chevron.right"
                  }
                  size={16}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                  weight="semibold"
                />
              ) : null}
            </View>
          )
        }
      />
    </RowPressable>
  );
}
