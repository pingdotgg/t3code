import type { ReactNode } from "react";
import { Pressable } from "react-native";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { cn } from "../../lib/cn";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { AppText } from "./AppText";
import { SurfaceFrame } from "./SurfaceFrame";

export interface ButtonProps {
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
  readonly size?: "default" | "compact";
}

const TONE_CLASS_NAMES = {
  contrast: ["bg-foreground", "text-screen"],
  primary: ["bg-primary", "text-primary-foreground"],
  secondary: ["bg-secondary", "text-secondary-foreground"],
  danger: ["bg-danger", "text-danger-foreground"],
  text: ["bg-transparent", "text-primary-text"],
} as const;

export function Button(props: ButtonProps) {
  const tone = props.tone ?? "secondary";
  const [containerClassName, labelClassName] = TONE_CLASS_NAMES[tone];
  const disabled = Boolean(props.disabled || props.loading);
  const { surfaceTokens } = useAppearancePreferences();
  const sizeClassName =
    props.size === "compact" ? "min-h-10 px-5" : "min-h-[44px] px-6 android:min-h-[48px]";

  const surface =
    !disabled && surfaceTokens
      ? tone === "primary"
        ? { tokens: surfaceTokens.lit, foregroundColor: surfaceTokens.litForegroundColor }
        : tone === "secondary"
          ? { tokens: surfaceTokens.raised, foregroundColor: surfaceTokens.raisedForegroundColor }
          : tone === "danger"
            ? {
                tokens: surfaceTokens.destructive,
                foregroundColor: surfaceTokens.destructiveForegroundColor,
              }
            : null
      : null;

  if (surface !== null) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        accessibilityHint={props.accessibilityHint}
        accessibilityState={{ disabled: false, busy: false }}
        disabled={false}
        onPress={props.onPress}
        className={cn("active:opacity-80", props.fullWidth ? "w-full" : "max-w-full self-start")}
      >
        <SurfaceFrame
          tokens={surface.tokens}
          borderRadius={999}
          className={props.fullWidth ? "w-full" : "max-w-full"}
          contentClassName={cn("flex-row items-center justify-center gap-2", sizeClassName)}
        >
          {props.icon ? (
            <SymbolView name={props.icon} size={18} tintColor={surface.foregroundColor} />
          ) : null}
          <AppText
            className="min-w-0 shrink text-center font-t3-medium"
            style={{ color: surface.foregroundColor }}
          >
            {props.label}
          </AppText>
        </SurfaceFrame>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled, busy: Boolean(props.loading) }}
      disabled={disabled}
      onPress={props.onPress}
      className={cn(
        "flex-row items-center justify-center gap-2 rounded-full active:opacity-70",
        sizeClassName,
        props.fullWidth ? "w-full" : "self-start",
        disabled ? "bg-subtle-strong" : containerClassName,
        props.disabled && "opacity-50",
      )}
    >
      {props.loading ? (
        <AppActivityIndicator colorClassName="accent-foreground-muted" />
      ) : props.leading ? (
        props.leading
      ) : props.icon ? (
        <SymbolView
          name={props.icon}
          size={18}
          tintColorClassName={
            disabled ? "accent-foreground-muted" : labelClassName.replace("text-", "accent-")
          }
        />
      ) : null}
      <AppText
        className={cn(
          "min-w-0 shrink text-center font-t3-medium",
          disabled ? "text-foreground-muted" : labelClassName,
        )}
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}
