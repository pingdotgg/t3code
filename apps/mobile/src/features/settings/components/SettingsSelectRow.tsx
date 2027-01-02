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
  /** One line under the label, such as which environment can't change. */
  readonly description?: string | undefined;
  readonly valueIcon?: ReactNode;
  /** Empty while nothing can be picked: the row is then a disabled button. */
  readonly actions?: MenuAction[];
  readonly onSelect?: (id: string) => void;
  readonly borderTop?: boolean;
  /** Lines the label up with the rows above that have an icon, at the height of a stepper row. */
  readonly indented?: boolean;
  /** Dims the row and keeps its menu closed, such as while a save is in flight. */
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const { actions } = props;
  const className = cn(
    "min-h-14 flex-row items-center gap-3 px-4 py-3",
    (props.description || props.indented) && "min-h-18",
    props.borderTop && "border-t border-border-subtle",
    props.disabled && "opacity-45",
  );
  const content = (
    <>
      {props.indented ? <View className="size-6" /> : null}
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
      {props.description ? (
        <View className="shrink gap-1">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {props.label}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
            {props.description}
          </Text>
        </View>
      ) : (
        <Text textRole="body" className="shrink text-foreground" numberOfLines={1}>
          {props.label}
        </Text>
      )}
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
  const accessibilityLabel = [
    gt`${{ label: props.label }}, ${{ value: props.value }}`,
    props.description,
  ]
    .filter(Boolean)
    .join(", ");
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
