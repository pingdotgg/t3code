import type { ReactNode } from "react";
import { Pressable, StyleSheet, View, type ColorValue } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { flattenThemeColor } from "../../lib/mobileTheme";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { ShimmeringWorkContent } from "./thread-work-log";

export function ThreadContextDivider(props: {
  label: string;
  detail?: string | undefined;
  icon?: AppSymbolName;
  iconColor: ColorValue;
  active?: boolean;
  failed?: boolean;
  children?: ReactNode;
}) {
  const hasDetail = Boolean(props.detail);
  return (
    <View
      className={
        hasDetail
          ? "mb-3 flex-row items-start gap-1.5 px-1 py-1"
          : "mb-3 flex-row items-center gap-1.5 px-1 py-1"
      }
    >
      {props.icon ? (
        <View className={hasDetail ? "mt-0.5 shrink-0" : "shrink-0"}>
          <SymbolView
            name={props.icon}
            size={13}
            tintColor={props.failed ? undefined : props.iconColor}
            tintColorClassName={props.failed ? "accent-danger-foreground" : undefined}
            type="monochrome"
          />
        </View>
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
        ) : hasDetail ? (
          <Text className="min-w-0 flex-1 shrink text-xs text-foreground-muted">
            <Text
              className={
                props.failed
                  ? "font-t3-medium text-xs text-danger-foreground"
                  : "font-t3-medium text-xs text-foreground-muted"
              }
            >
              {props.label}
            </Text>{" "}
            {props.detail}
          </Text>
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
  readonly detail?: string;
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

/** A calm status bar closing the feed with its action pill, integrated and opaque over scrolled text. */
export function ThreadStatusLine(props: {
  readonly line: ThreadStatusLineModel;
  readonly iconColor: ColorValue;
}) {
  const { line } = props;
  const { action } = line;
  const { surfaceTokens, themeVariables } = useAppearancePreferences();
  const backgroundColor = flattenThemeColor(
    surfaceTokens.card.backgroundColor,
    themeVariables["--color-screen"],
  );
  const borderColor =
    surfaceTokens.card.borderColor === "transparent"
      ? themeVariables["--color-border-subtle"]
      : surfaceTokens.card.borderColor;
  const body = (
    <>
      <SymbolView name={line.icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
        <Text
          className={
            line.detail
              ? "shrink-0 font-t3-medium text-xs text-foreground-secondary"
              : "min-w-0 shrink font-t3-medium text-xs text-foreground-muted"
          }
          numberOfLines={1}
        >
          {line.label}
        </Text>
        {line.detail ? (
          <Text
            className="min-w-0 flex-1 text-xs text-foreground-muted"
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {line.detail}
          </Text>
        ) : null}
      </View>
    </>
  );
  return (
    <View
      className="mb-2.5 flex-row items-center gap-2 rounded-2xl px-3 py-2"
      style={{ backgroundColor, borderColor, borderWidth: StyleSheet.hairlineWidth }}
    >
      {line.onOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={line.accessibilityLabel ?? line.label}
          onPress={line.onOpen}
          hitSlop={6}
          className="min-w-0 flex-1 flex-row items-center gap-2 active:opacity-70"
        >
          {body}
        </Pressable>
      ) : (
        <View
          accessible
          accessibilityLabel={line.accessibilityLabel ?? line.label}
          className="min-w-0 flex-1 flex-row items-center gap-2"
        >
          {body}
        </View>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={action.accessibilityLabel}
        accessibilityState={{ disabled: action.disabled }}
        disabled={action.disabled}
        onPress={action.onPress}
        hitSlop={6}
        className={`shrink-0 rounded-full bg-subtle px-2.5 py-1 active:opacity-70 ${action.disabled ? "opacity-50" : ""}`}
      >
        <Text className="font-t3-medium text-xs text-foreground-secondary">{action.label}</Text>
      </Pressable>
    </View>
  );
}
