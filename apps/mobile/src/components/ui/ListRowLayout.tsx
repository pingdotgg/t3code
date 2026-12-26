import type { ReactNode } from "react";
import { Platform, useWindowDimensions, View } from "react-native";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";

export interface ListRowContentProps {
  readonly icon?: AppSymbolName;
  /** Drawn in the icon column for marks a single symbol can't express. */
  readonly leading?: ReactNode;
  /** Right before the label, such as a status dot. */
  readonly mark?: ReactNode;
  readonly label: string;
  readonly description?: string;
  /** Why the row's last action failed, in the failure color. */
  readonly problem?: string | undefined;
  readonly detail?: string;
  /** Rich secondary content under the description, such as scores with emphasized values. */
  readonly meta?: ReactNode;
  readonly disabled?: boolean;
  /** Keeps what is under the label to one line, for a row that shows all of it when tapped. */
  readonly oneLine?: boolean;
}

export function ListRowLayout({
  icon,
  leading,
  mark,
  label,
  description,
  problem,
  detail,
  meta,
  disabled,
  oneLine,
  accessory,
  tone = "default",
}: ListRowContentProps & { readonly accessory?: ReactNode; readonly tone?: "default" | "danger" }) {
  const { fontScale } = useWindowDimensions();
  const stackDetail = fontScale >= 1.5;
  return (
    <View
      className={cn(
        "min-h-14 flex-row items-center gap-3 px-4 py-3",
        (description || problem) && "min-h-18",
        disabled && "opacity-45",
      )}
    >
      {icon ? (
        <View className="size-6 items-center justify-center">
          <SymbolView
            name={icon}
            size={Platform.OS === "android" ? 24 : 22}
            tintColorClassName={tone === "danger" ? "accent-danger-foreground" : "accent-icon"}
            type="monochrome"
            weight="regular"
          />
        </View>
      ) : leading ? (
        <View className="size-6 items-center justify-center">{leading}</View>
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row items-center gap-1.5">
          {mark}
          <AppText
            textRole="body"
            className={cn(
              "shrink",
              tone === "danger" ? "text-danger-foreground" : "text-foreground",
            )}
          >
            {label}
          </AppText>
        </View>
        {description ? (
          <AppText
            textRole="footnote"
            className="text-foreground-muted"
            numberOfLines={oneLine ? 1 : undefined}
          >
            {description}
          </AppText>
        ) : null}
        {problem ? (
          <AppText
            textRole="footnote"
            className="text-danger-foreground"
            numberOfLines={oneLine ? 1 : undefined}
          >
            {problem}
          </AppText>
        ) : null}
        {meta}
        {detail && stackDetail ? (
          <AppText textRole="footnote" className="text-foreground-muted">
            {detail}
          </AppText>
        ) : null}
      </View>
      {detail && !stackDetail ? (
        <AppText
          textRole="footnote"
          className="max-w-[40%] shrink text-right text-foreground-muted"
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
