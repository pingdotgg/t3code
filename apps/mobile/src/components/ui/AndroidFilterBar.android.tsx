import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import ReiconChevronDown from "reicon-react-native/icons/ChevronDown";

import { cn } from "../../lib/cn";
import { ANDROID_SHAPE, ANDROID_SIZE } from "../../lib/designTokens";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { useControlTheme } from "./useControlTheme";

export function AndroidFilterBar(props: {
  readonly children: ReactNode;
  readonly trailing?: ReactNode;
}) {
  return (
    <View className="min-w-0 shrink flex-row items-center gap-1">
      {props.children}
      {props.trailing ? <View className="shrink-0">{props.trailing}</View> : null}
    </View>
  );
}

export function AndroidFilterButton(props: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly accessibilityValue?: string;
  readonly active: boolean;
  readonly expanded?: boolean;
  readonly icon?: AppSymbolName;
  readonly selectionIcon?: AppSymbolName;
  readonly pill?: boolean;
  readonly onPress: () => void;
}) {
  const { colors } = useControlTheme();
  const selected = props.active || props.expanded;
  // Material filter chip: 32dp tall, small corners, outlined until it narrows the list.
  const chip = cn(
    props.pill ? "border" : undefined,
    selected ? "border-transparent bg-thread-selected" : props.pill ? "border-border" : "bg-subtle",
  );
  return (
    <Pressable
      className="min-h-[48px] min-w-[48px] max-w-full shrink justify-center active:opacity-70"
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityValue={
        props.accessibilityValue === undefined ? undefined : { text: props.accessibilityValue }
      }
      accessibilityState={{ selected: props.active, expanded: props.expanded }}
      onPress={props.onPress}
    >
      {props.icon ? (
        <View
          className={cn("items-center justify-center self-center", chip)}
          style={{
            width: props.pill ? ANDROID_SIZE.chip : 48,
            height: props.pill ? ANDROID_SIZE.chip : 48,
            borderRadius: ANDROID_SHAPE.small,
          }}
        >
          <SymbolView
            name={props.selectionIcon ?? props.icon}
            size={18}
            tintColorClassName={
              selected ? "accent-thread-selected-foreground" : "accent-header-foreground"
            }
          />
        </View>
      ) : (
        <View
          className={cn("flex-row items-center gap-1", chip)}
          style={{
            minHeight: ANDROID_SIZE.chip,
            borderRadius: ANDROID_SHAPE.small,
            paddingLeft: props.selectionIcon ? 8 : 12,
            paddingRight: 8,
          }}
        >
          {props.selectionIcon ? (
            <View className="shrink-0 items-center justify-center">
              <SymbolView
                name={props.selectionIcon}
                size={15}
                tintColorClassName={
                  selected ? "accent-thread-selected-foreground" : "accent-header-foreground"
                }
              />
            </View>
          ) : null}
          <AppText
            className={cn(
              "min-w-0 shrink font-t3-medium text-xs",
              selected ? "text-thread-selected-foreground" : "text-header-foreground",
            )}
            numberOfLines={1}
          >
            {props.label}
          </AppText>
          <View className="shrink-0 items-center justify-center">
            <ReiconChevronDown
              size={16}
              color={
                colors[selected ? "--color-thread-selected-foreground-muted" : "--color-icon-muted"]
              }
            />
          </View>
        </View>
      )}
    </Pressable>
  );
}
