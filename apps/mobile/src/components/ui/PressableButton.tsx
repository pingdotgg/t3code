import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { Pressable, View } from "react-native";
import type { ReactNode } from "react";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { AppText } from "./AppText";
import { cn } from "../../lib/cn";

export interface PressableButtonProps {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly icon?: AppSymbolName;
  /** A mark that is not a system symbol, such as a provider's logo; shown in place of `icon`. */
  readonly leading?: ReactNode;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly accessibilityHint?: string;
  readonly loading?: boolean;
  readonly tone?: "primary" | "secondary" | "danger" | "text" | "contrast";
  readonly fullWidth?: boolean;
  /** Fills a stretched row slot so siblings keep one height while wrapped labels grow it. */
  readonly stretch?: boolean;
  readonly size?: "default" | "compact" | "inline";
}

const TONE_CLASS_NAMES = {
  contrast: ["bg-foreground", "text-screen"],
  primary: ["bg-primary", "text-primary-foreground"],
  secondary: ["border border-secondary-border/80 bg-secondary", "text-secondary-foreground"],
  danger: ["bg-danger", "text-danger-foreground"],
  text: ["bg-transparent", "text-primary-text"],
} as const;

const TOUCH_CLASS_NAMES = {
  default: "min-h-[44px] android:min-h-[48px]",
  compact: "min-h-[44px] android:min-h-[48px]",
  inline: "min-h-[44px] min-w-[44px] android:min-h-[48px] android:min-w-[48px]",
} as const;

const CAPSULE_CLASS_NAMES = {
  default: "min-h-[40px] px-5 py-2",
  compact: "min-h-[36px] px-4 py-1.5",
  inline: "min-h-[34px] px-3.5 py-1",
} as const;

export function PressableButton(props: PressableButtonProps) {
  const tone = props.tone ?? "secondary";
  const size = props.size ?? "default";
  const [containerClassName, labelClassName] = TONE_CLASS_NAMES[tone];
  const disabled = Boolean(props.disabled || props.loading);
  const isTextTone = tone === "text";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled, busy: Boolean(props.loading) }}
      disabled={disabled}
      onPress={props.onPress}
      className={cn(
        "items-center justify-center active:opacity-70",
        TOUCH_CLASS_NAMES[size],
        props.fullWidth ? "w-full" : props.stretch ? "grow self-stretch" : "self-start",
      )}
    >
      <View
        className={cn(
          "flex-row items-center justify-center gap-1.5 rounded-full",
          CAPSULE_CLASS_NAMES[size],
          isTextTone && size === "inline" && "px-2",
          (props.fullWidth || props.stretch) && "w-full",
          props.stretch && "grow",
          isTextTone ? "bg-transparent" : disabled ? "bg-foreground/[0.08]" : containerClassName,
          isTextTone && props.disabled && "opacity-50",
        )}
      >
        {props.loading ? (
          <AppActivityIndicator size="small" colorClassName="accent-foreground-muted" />
        ) : props.leading ? (
          props.leading
        ) : props.icon ? (
          <SymbolView
            name={props.icon}
            size={size === "inline" ? 15 : 18}
            tintColorClassName={
              disabled ? "accent-foreground-muted" : labelClassName.replace("text-", "accent-")
            }
          />
        ) : null}
        <AppText
          className={cn(
            "min-w-0 shrink text-center font-t3-medium",
            size === "inline" ? "text-xs" : "text-sm",
            disabled ? "text-foreground-muted" : labelClassName,
          )}
          numberOfLines={props.stretch ? undefined : 1}
        >
          {props.label}
        </AppText>
      </View>
    </Pressable>
  );
}
