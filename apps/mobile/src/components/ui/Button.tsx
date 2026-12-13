import type { ReactNode } from "react";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { Pressable } from "react-native";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { AppText } from "./AppText";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { cn } from "../../lib/cn";
import { themeColorWithContrast } from "../../lib/mobileTheme";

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
  /** `destructive` is the final step of an irreversible action, filled like a dialog's. */
  readonly tone?: "primary" | "secondary" | "danger" | "destructive" | "text" | "contrast";
  readonly fullWidth?: boolean;
  readonly size?: "default" | "compact";
}

const TONE_CLASS_NAMES = {
  contrast: ["bg-foreground", "text-screen"],
  primary: ["bg-primary", "text-primary-foreground"],
  secondary: ["bg-secondary", "text-secondary-foreground"],
  danger: ["bg-danger", "text-danger-foreground"],
  text: ["bg-transparent", "text-primary-text"],
  destructive: ["", "text-white"],
} as const;

export function Button(props: ButtonProps) {
  return props.tone === "destructive" ? (
    <DestructiveButton {...props} />
  ) : (
    <ButtonBody {...props} />
  );
}

/** The danger color can be pastel in dark themes, so the fill darkens until white reads on it. */
function DestructiveButton(props: ButtonProps) {
  const { themeVariables } = useAppearancePreferences();
  return (
    <ButtonBody
      {...props}
      fill={themeColorWithContrast(themeVariables["--color-danger-foreground"], "#ffffff")}
    />
  );
}

function ButtonBody(props: ButtonProps & { readonly fill?: string }) {
  const [containerClassName, labelClassName] = TONE_CLASS_NAMES[props.tone ?? "secondary"];
  const disabled = Boolean(props.disabled || props.loading);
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
        props.size === "compact" ? "min-h-10 px-5" : "min-h-[44px] px-6 android:min-h-[48px]",
        props.fullWidth ? "w-full" : "self-start",
        disabled ? "bg-subtle-strong" : containerClassName,
        props.disabled && "opacity-50",
      )}
      style={disabled || props.fill === undefined ? undefined : { backgroundColor: props.fill }}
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
