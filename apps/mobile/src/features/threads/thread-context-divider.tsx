import type { ReactNode } from "react";
import { Pressable, View, type ColorValue } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { ShimmeringWorkContent } from "./thread-work-log";

export function ThreadContextDivider(props: {
  label: string;
  icon?: AppSymbolName;
  iconColor: ColorValue;
  active?: boolean;
  failed?: boolean;
  children?: ReactNode;
}) {
  return (
    <View className="mb-3 flex-row items-center gap-1.5 px-1 py-1">
      {props.icon ? (
        <SymbolView
          name={props.icon}
          size={13}
          tintColor={props.failed ? undefined : props.iconColor}
          tintColorClassName={props.failed ? "accent-danger-foreground" : undefined}
          type="monochrome"
        />
      ) : null}
      <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
        {props.active ? (
          <ShimmeringWorkContent
            className="max-w-full flex-none"
            textClassName="font-t3-medium"
            compact
            icon="brain"
            iconSubtleColor={props.iconColor}
            label={props.label}
            showIcon={false}
          />
        ) : (
          <Text
            className={
              props.failed
                ? "max-w-full shrink font-t3-medium text-xs text-danger-foreground"
                : "max-w-full shrink font-t3-medium text-xs text-foreground-muted"
            }
          >
            {props.label}
          </Text>
        )}
        {props.children}
      </View>
    </View>
  );
}

export interface ThreadStatusLineModel {
  readonly key: string;
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly accessibilityLabel?: string;
  /** Tapping the label opens the state's detail. */
  readonly onOpen?: () => void;
  readonly action: {
    readonly label: string;
    readonly accessibilityLabel: string;
    readonly disabled: boolean;
    readonly onPress: () => void;
  };
}

/** A thread state that closes the feed with its one action, left-aligned as on web. */
export function ThreadStatusLine(props: {
  readonly line: ThreadStatusLineModel;
  readonly iconColor: ColorValue;
}) {
  const { line } = props;
  const { action } = line;
  const body = (
    <>
      <SymbolView name={line.icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="shrink font-t3-medium text-xs text-foreground-muted" numberOfLines={1}>
        {line.label}
      </Text>
    </>
  );
  return (
    <View className="mb-3 flex-row items-center gap-1.5 px-1 py-1">
      {line.onOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={line.accessibilityLabel ?? line.label}
          onPress={line.onOpen}
          hitSlop={8}
          className="shrink flex-row items-center gap-1.5 active:opacity-70"
        >
          {body}
        </Pressable>
      ) : (
        <View
          accessible
          accessibilityLabel={line.accessibilityLabel ?? line.label}
          className="shrink flex-row items-center gap-1.5"
        >
          {body}
        </View>
      )}
      <Text className="text-xs text-foreground-muted">·</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={action.accessibilityLabel}
        accessibilityState={{ disabled: action.disabled }}
        disabled={action.disabled}
        onPress={action.onPress}
        hitSlop={8}
        className={`active:opacity-70 ${action.disabled ? "opacity-50" : ""}`}
      >
        <Text className="font-t3-medium text-xs text-foreground">{action.label}</Text>
      </Pressable>
    </View>
  );
}
