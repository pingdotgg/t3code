import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

import { cn } from "../../lib/cn";

export function ProfileSectionHeader(props: { readonly children: string }) {
  return (
    <Text className="min-h-4 border-b border-border px-6 pt-8 pb-4 text-xs font-medium tracking-[0.3px] text-foreground-muted">
      {props.children.toUpperCase()}
    </Text>
  );
}

export function ProfileRow(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly accessory?: ReactNode;
}) {
  return (
    <View
      collapsable={false}
      className="flex-row items-center gap-3 border-b border-border px-6 py-4"
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="min-h-[22px] text-base text-foreground" numberOfLines={1}>
          {props.title}
        </Text>
        <Text className="min-h-5 text-sm text-foreground-muted" numberOfLines={2}>
          {props.subtitle}
        </Text>
      </View>
      {props.accessory}
    </View>
  );
}

export function ProfileButtonRow(props: {
  readonly label: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="border-b border-border px-6 py-4 active:opacity-60 disabled:opacity-50"
    >
      <Text
        className={cn(
          "text-base font-semibold",
          props.destructive ? "text-danger-foreground" : "text-foreground",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
