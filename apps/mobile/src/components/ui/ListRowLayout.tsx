import type { ReactNode } from "react";
import { Platform, useWindowDimensions, View } from "react-native";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";

export interface ListRowContentProps {
  readonly icon?: AppSymbolName;
  /** Drawn in the icon column for marks a single symbol can't express. */
  readonly leading?: ReactNode;
  readonly label: string;
  readonly description?: string;
  readonly detail?: string;
  /** Rich secondary content under the description, such as scores with emphasized values. */
  readonly meta?: ReactNode;
  readonly disabled?: boolean;
}

export function ListRowLayout({
  icon,
  leading,
  label,
  description,
  detail,
  meta,
  disabled,
  accessory,
  tone = "default",
}: ListRowContentProps & {
  readonly accessory?: ReactNode;
  readonly tone?: "default" | "danger" | "selected";
}) {
  const { fontScale } = useWindowDimensions();
  const stackDetail = fontScale >= 1.5;
  const iconTintClassName =
    tone === "danger"
      ? "accent-danger-foreground"
      : tone === "selected"
        ? "accent-thread-selected-foreground"
        : "accent-icon";
  const labelClassName =
    tone === "danger"
      ? "text-danger-foreground"
      : tone === "selected"
        ? "text-thread-selected-foreground"
        : "text-foreground";
  const mutedClassName =
    tone === "selected" ? "text-thread-selected-foreground-muted" : "text-foreground-muted";
  return (
    <View
      className={cn(
        "min-h-14 flex-row items-center gap-3 px-4 py-3",
        description && "min-h-18",
        disabled && "opacity-45",
      )}
    >
      {icon ? (
        <View className="size-6 items-center justify-center">
          <SymbolView
            name={icon}
            size={Platform.OS === "android" ? 24 : 22}
            tintColorClassName={iconTintClassName}
            type="monochrome"
            weight="regular"
          />
        </View>
      ) : leading ? (
        <View className="size-6 items-center justify-center">{leading}</View>
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        <AppText textRole="body" className={labelClassName}>
          {label}
        </AppText>
        {description ? (
          <AppText textRole="footnote" className={mutedClassName}>
            {description}
          </AppText>
        ) : null}
        {meta}
        {detail && stackDetail ? (
          <AppText textRole="footnote" className={mutedClassName}>
            {detail}
          </AppText>
        ) : null}
      </View>
      {detail && !stackDetail ? (
        <AppText
          textRole="footnote"
          className={cn("max-w-[40%] shrink text-right", mutedClassName)}
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {detail}
        </AppText>
      ) : null}
      {accessory}
    </View>
  );
}
