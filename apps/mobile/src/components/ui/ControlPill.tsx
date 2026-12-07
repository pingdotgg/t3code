import { GlassView } from "expo-glass-effect";
import { type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { withUniwind } from "uniwind";
import { cn } from "../../lib/cn";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { SymbolView } from "./AppSymbol";
import { AppText as Text } from "./AppText";
import { IconButton } from "./IconButton";
import { Button } from "./Button";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

const ControlPillGlass = withUniwind(GlassView, {
  style: { fromClassName: "className" },
});

export function ControlPill(props: {
  readonly icon?: ComponentProps<typeof SymbolView>["name"];
  readonly iconNode?: ReactNode;
  readonly label?: string;
  readonly accessibilityLabel?: string;
  readonly onPress?: () => void;
  readonly variant?: "circle" | "pill" | "primary" | "danger";
  readonly glass?: boolean;
  readonly colorScheme?: "light" | "dark";
  readonly disabled?: boolean;
  readonly className?: string;
}) {
  const variant = props.variant ?? "circle";
  const useGlass = Boolean(props.glass) && NATIVE_LIQUID_GLASS_SUPPORTED;
  const { smallIconSize } = useAndroidControlSizing();

  const iconTintClassName =
    variant === "primary"
      ? props.disabled
        ? "accent-icon-subtle"
        : "accent-primary-foreground"
      : variant === "danger"
        ? "accent-danger-foreground"
        : "accent-icon";

  const isCircle =
    variant === "circle" || variant === "danger" || (variant === "primary" && !props.label);
  const surfaceClassName = useGlass
    ? "bg-transparent"
    : props.glass
      ? "border border-border bg-glass-fallback shadow-md shadow-black/10"
      : variant === "primary"
        ? props.disabled
          ? "bg-subtle-strong"
          : "bg-primary"
        : variant === "danger"
          ? "bg-danger"
          : "bg-subtle";
  const containerClassName = cn(
    isCircle
      ? props.glass
        ? "h-11 w-11 items-center justify-center rounded-full"
        : "h-[44px] w-[44px] items-center justify-center rounded-full android:h-[48px] android:w-[48px]"
      : variant === "primary"
        ? "h-[44px] flex-row items-center justify-center gap-2 rounded-full px-5 android:h-[48px]"
        : "h-[44px] flex-row items-center justify-center gap-2 rounded-full px-3.5 android:h-[48px]",
    surfaceClassName,
    props.className,
  );
  const labelClassName = cn(
    "text-center text-xs font-t3-bold",
    variant === "primary"
      ? props.disabled
        ? "text-foreground-muted"
        : "text-primary-foreground"
      : variant === "danger"
        ? "text-danger-foreground"
        : "text-foreground",
  );

  if (
    Platform.OS === "android" &&
    !props.glass &&
    (variant === "pill" || variant === "primary") &&
    props.label &&
    props.onPress &&
    !props.icon &&
    !props.iconNode &&
    !props.className &&
    (!props.accessibilityLabel || props.accessibilityLabel === props.label)
  ) {
    return (
      <Button
        label={props.label}
        onPress={props.onPress}
        disabled={props.disabled}
        tone={variant === "primary" ? "primary" : "secondary"}
      />
    );
  }

  if (
    Platform.OS === "android" &&
    !props.glass &&
    props.accessibilityLabel &&
    props.icon &&
    !props.iconNode &&
    !props.label &&
    !props.className
  ) {
    return (
      <IconButton
        accessibilityLabel={props.accessibilityLabel}
        icon={props.icon}
        onPress={props.onPress}
        disabled={props.disabled}
        variant={variant === "primary" ? "primary" : variant === "danger" ? "danger" : "tonal"}
      />
    );
  }

  const pressable = (
    <Pressable
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityRole="button"
      onPress={props.onPress}
      disabled={props.disabled}
      className={containerClassName}
    >
      {props.iconNode ? (
        <View className="h-4 w-4 items-center justify-center">{props.iconNode}</View>
      ) : props.icon ? (
        <SymbolView
          name={props.icon}
          size={smallIconSize}
          tintColorClassName={iconTintClassName}
          type="monochrome"
        />
      ) : null}
      {props.label ? <Text className={labelClassName}>{props.label}</Text> : null}
    </Pressable>
  );

  if (useGlass) {
    // No overflow-hidden on interactive GlassView: clipsToBounds clips UIKit's interactive glass highlight inside the expanding rim.
    return (
      <ControlPillGlass
        colorScheme={props.colorScheme}
        glassEffectStyle="regular"
        isInteractive
        className={cn("h-11 items-center justify-center rounded-full", isCircle && "w-11")}
      >
        {pressable}
      </ControlPillGlass>
    );
  }

  return pressable;
}
