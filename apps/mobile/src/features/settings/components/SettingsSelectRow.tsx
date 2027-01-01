import type { MenuAction } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";

import { type AppSymbolName, SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Menu } from "../../../components/ui/Menu";
import { cn } from "../../../lib/cn";

/** A label and its value, opening a menu to pick another; plain text without `actions`. */
export function SettingsSelectRow(props: {
  readonly icon?: AppSymbolName;
  readonly label: string;
  readonly value: string;
  readonly valueIcon?: ReactNode;
  /** Empty while nothing can be picked: the row is then a disabled button. */
  readonly actions?: MenuAction[];
  readonly onSelect?: (id: string) => void;
  readonly borderTop?: boolean;
  /** Dims the row and keeps its menu closed, such as while a save is in flight. */
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const { actions } = props;
  const className = cn(
    "min-h-14 flex-row items-center gap-3 px-4 py-3",
    props.borderTop && "border-t border-border-subtle",
    props.disabled && "opacity-45",
  );
  const content = (
    <>
      {props.icon ? (
        <View className="size-6 items-center justify-center">
          <SymbolView
            name={props.icon}
            size={Platform.OS === "android" ? 24 : 22}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </View>
      ) : null}
      <Text textRole="body" className="shrink text-foreground" numberOfLines={1}>
        {props.label}
      </Text>
      <View className="min-w-20 flex-1 flex-row items-center justify-end gap-2">
        {props.valueIcon}
        <Text
          textRole="footnote"
          className="shrink text-right text-foreground-muted"
          numberOfLines={1}
        >
          {props.value}
        </Text>
      </View>
      {actions === undefined || actions.length === 0 ? null : (
        <SymbolView
          name="chevron.down"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      )}
    </>
  );
  if (actions === undefined) return <View className={className}>{content}</View>;
  const accessibilityLabel = gt`${{ label: props.label }}, ${{ value: props.value }}`;
  if (actions.length === 0 || props.disabled) {
    return (
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ disabled: true }}
        className={className}
      >
        {content}
      </View>
    );
  }
  return (
    <Menu
      actions={actions}
      onPressAction={({ nativeEvent }) => props.onSelect?.(nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        className={cn(className, "active:opacity-70")}
      >
        {content}
      </Pressable>
    </Menu>
  );
}
