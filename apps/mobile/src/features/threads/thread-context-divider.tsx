import { useGT } from "gt-react-native";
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
    <View className="mb-3 flex-row items-center gap-3 px-1 py-1">
      <View className="h-px min-w-4 flex-1 bg-separator" />
      <View className="shrink flex-row flex-wrap items-center justify-center gap-1.5">
        {/* One row, so a long label wraps beside its icon instead of under it. */}
        <View className="shrink flex-row items-center gap-1.5">
          {props.icon ? (
            <SymbolView name={props.icon} size={12} tintColor={props.iconColor} type="monochrome" />
          ) : null}
          {props.active ? (
            <ShimmeringWorkContent
              className="flex-none"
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
                  ? "shrink font-t3-medium text-xs text-danger-foreground"
                  : "shrink font-t3-medium text-xs text-foreground-muted"
              }
            >
              {props.label}
            </Text>
          )}
        </View>
        {props.children}
      </View>
      <View className="h-px min-w-4 flex-1 bg-separator" />
    </View>
  );
}

export interface ThreadStatusLineModel {
  readonly key: string;
  readonly icon: AppSymbolName;
  readonly subagentIcons?: ReactNode;
  readonly label: string;
  /** The state is live, so its label shimmers like running work. */
  readonly active?: boolean;
  /** The state waits for the user, so its icon stands out. */
  readonly attention?: boolean;
  readonly accessibilityLabel?: string;
  /** Tapping the label opens the state's detail. */
  readonly onOpen?: () => void;
  readonly action?: {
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
  readonly onClose?: () => void;
}) {
  const gt = useGT();
  const { line } = props;
  const { action } = line;
  const body = (
    <>
      <SymbolView
        name={line.icon}
        size={13}
        type="monochrome"
        {...(line.attention
          ? { tintColorClassName: "accent-warning-foreground" }
          : { tintColor: props.iconColor })}
      />
      {line.subagentIcons}
      {line.active ? (
        <ShimmeringWorkContent
          className="flex-none"
          textClassName="font-t3-medium"
          compact
          icon="brain"
          iconSubtleColor={props.iconColor}
          label={line.label}
          showIcon={false}
        />
      ) : (
        <Text className="shrink font-t3-medium text-xs text-foreground-muted" numberOfLines={1}>
          {line.label}
        </Text>
      )}
    </>
  );
  return (
    <View
      className={
        props.onClose
          ? "flex-row items-center gap-1.5 bg-thread-canvas pl-1 pr-4"
          : "mb-3 flex-row items-center gap-1.5 px-1 py-1"
      }
    >
      {props.onClose ? (
        <Pressable
          accessibilityLabel={gt`Close`}
          accessibilityRole="button"
          className="size-10 items-center justify-center active:opacity-70"
          onPress={props.onClose}
        >
          <SymbolView name="xmark" size={12} tintColor={props.iconColor} />
        </Pressable>
      ) : null}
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
      {action ? (
        <>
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
        </>
      ) : null}
    </View>
  );
}
