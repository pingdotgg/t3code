import type { ReactNode } from "react";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import { Pressable, TextInput as RNTextInput, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";

const ROW_CLASS_NAME = "min-h-14 flex-row items-center gap-3 px-4 py-3";

/** A labelled text field inside a settings section. */
export function TextFieldRow(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onEndEditing?: () => void;
  readonly placeholder?: string;
  readonly error?: string | null;
  readonly disabled?: boolean;
  readonly multiline?: boolean;
  readonly trailing?: ReactNode;
  readonly selectTextOnFocus?: boolean;
  readonly keyboardType?: "default" | "url" | "email-address";
  readonly borderTop?: boolean;
}) {
  return (
    <View className={cn("px-4 pb-1 pt-3", props.borderTop && "border-t border-border-subtle")}>
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <View className="flex-row items-center">
        <RNTextInput
          selectTextOnFocus={props.selectTextOnFocus}
          accessibilityLabel={props.label}
          value={props.value}
          readOnly={props.disabled}
          onChangeText={props.onChange}
          onEndEditing={props.onEndEditing}
          autoCapitalize="none"
          autoCorrect={false}
          multiline={props.multiline}
          keyboardType={props.keyboardType}
          textAlignVertical={props.multiline ? "top" : "center"}
          placeholder={props.placeholder}
          placeholderTextColorClassName="accent-foreground-muted"
          className={cn(
            "min-w-0 flex-1 font-sans text-base text-foreground",
            // 44pt: a field shorter than that is a hard target to hit.
            props.multiline ? "min-h-20 pt-2" : "min-h-[44px]",
          )}
        />
        {props.trailing}
      </View>
      {props.error ? (
        <Text className="pb-2 text-sm text-danger-foreground">{props.error}</Text>
      ) : null}
    </View>
  );
}

/** A labelled choice inside a settings section, picked from a native menu. */
export function MenuSelectRow(props: {
  readonly label: string;
  readonly value: string;
  readonly actions: MenuAction[];
  readonly leading?: ReactNode;
  readonly onSelect: (id: string) => void;
  readonly borderTop?: boolean;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const className = cn(ROW_CLASS_NAME, props.borderTop && "border-t border-border-subtle");
  const content = (
    <>
      {props.leading}
      <Text textRole="body" className="text-foreground">
        {props.label}
      </Text>
      <Text
        textRole="footnote"
        className="min-w-0 flex-1 text-right text-foreground-muted"
        numberOfLines={1}
      >
        {props.value}
      </Text>
    </>
  );
  if (props.disabled || props.actions.length < 2) {
    return <View className={cn(className, props.disabled && "opacity-50")}>{content}</View>;
  }
  return (
    <Menu
      actions={props.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${{ label: props.label }}, ${{ value: props.value }}`}
        className={cn(className, "active:opacity-70")}
      >
        {content}
        <SymbolView
          name="chevron.down"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      </Pressable>
    </Menu>
  );
}
