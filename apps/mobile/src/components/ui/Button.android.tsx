import { SymbolView } from "./AppSymbol";
import { NativeThemeHost } from "./NativeThemeHost.android";
import {
  Box,
  Button as ComposeButton,
  LoadingIndicator,
  FilledTonalButton,
  Row,
  RNHostView,
  Text,
  TextButton,
} from "@expo/ui/jetpack-compose";
import { defaultMinSize, fillMaxWidth, semantics, size } from "@expo/ui/jetpack-compose/modifiers";
import { Pressable, View } from "react-native";

import { useControlTheme } from "./useControlTheme";
import { useScaledTextRole } from "../../features/settings/appearance/useScaledTextRole";
import type { ButtonProps } from "./Button";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { AppText } from "./AppText";
import { cn } from "../../lib/cn";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

const STRETCH_TONE_CLASS_NAMES = {
  contrast: ["bg-foreground", "text-screen"],
  primary: ["bg-primary", "text-primary-foreground"],
  secondary: ["bg-secondary", "text-secondary-foreground"],
  danger: ["bg-danger", "text-danger-foreground"],
  text: ["bg-transparent", "text-primary-text"],
} as const;

const STRETCH_SIZE_CLASS_NAMES = {
  default: "min-h-[44px] px-6 android:min-h-[48px]",
  compact: "min-h-10 px-5",
  inline: "min-h-11 min-w-11 px-2.5",
} as const;

function StretchButton(props: ButtonProps) {
  const [containerClassName, labelClassName] = STRETCH_TONE_CLASS_NAMES[props.tone ?? "secondary"];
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
        STRETCH_SIZE_CLASS_NAMES[props.size ?? "default"],
        props.fullWidth ? "w-full" : "self-start",
        "grow",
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
          props.size === "inline" && "text-sm",
          disabled ? "text-foreground-muted" : labelClassName,
        )}
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}

export function Button(props: ButtonProps) {
  const { colors } = useControlTheme();
  const typography = useScaledTextRole("footnote");
  const { scale, mediumIconSize } = useAndroidControlSizing();
  if (props.stretch) {
    return <StretchButton {...props} />;
  }
  const tone = props.tone ?? "secondary";
  const Component =
    tone === "text" ? TextButton : tone === "secondary" ? FilledTonalButton : ComposeButton;
  const containerColor =
    tone === "contrast"
      ? colors["--color-foreground"]
      : tone === "primary"
        ? colors["--color-primary"]
        : tone === "danger"
          ? colors["--color-danger"]
          : tone === "text"
            ? "#00000000"
            : colors["--color-secondary"];
  const contentColor =
    tone === "contrast"
      ? colors["--color-screen"]
      : tone === "primary"
        ? colors["--color-primary-foreground"]
        : tone === "danger"
          ? colors["--color-danger-foreground"]
          : tone === "text"
            ? colors["--color-primary-text"]
            : colors["--color-secondary-foreground"];
  const contentDescription =
    props.accessibilityLabel && props.accessibilityLabel !== props.label
      ? props.accessibilityLabel
      : undefined;
  return (
    <View
      accessible={false}
      style={[
        props.fullWidth ? { width: "100%" } : { alignSelf: "flex-start" },
        props.disabled && { opacity: 0.5 },
      ]}
    >
      <NativeThemeHost
        matchContents={props.fullWidth ? { vertical: true } : true}
        ignoreSafeAreaKeyboardInsets
        style={props.fullWidth ? { width: "100%" } : { alignSelf: "flex-start" }}
      >
        <Component
          enabled={!props.disabled && !props.loading}
          onClick={props.onPress}
          {...(props.size === "inline" ? { contentPadding: { start: 8, end: 8 } } : {})}
          modifiers={[
            defaultMinSize({ minHeight: 48 }),
            ...(props.fullWidth ? [fillMaxWidth()] : []),
            ...(contentDescription ? [semantics({ contentDescription })] : []),
          ]}
          colors={{
            containerColor,
            contentColor,
            disabledContainerColor: colors["--color-subtle-strong"],
            disabledContentColor: colors["--color-foreground-muted"],
          }}
        >
          <Row verticalAlignment="center">
            {props.loading ? (
              <>
                <LoadingIndicator
                  modifiers={[size(mediumIconSize, mediumIconSize)]}
                  color={colors["--color-foreground-muted"]}
                />
                <Box modifiers={[size(8 * scale, 1)]} />
              </>
            ) : props.icon ? (
              <>
                <RNHostView matchContents modifiers={[size(mediumIconSize, mediumIconSize)]}>
                  <View
                    accessible={false}
                    importantForAccessibility="no-hide-descendants"
                    style={{ width: mediumIconSize, height: mediumIconSize }}
                  >
                    <SymbolView
                      name={props.icon}
                      size={mediumIconSize}
                      tintColor={props.disabled ? colors["--color-foreground-muted"] : contentColor}
                    />
                  </View>
                </RNHostView>
                <Box modifiers={[size(8 * scale, 1)]} />
              </>
            ) : null}
            <Text style={{ ...typography, fontWeight: "500" }}>{props.label}</Text>
          </Row>
        </Component>
      </NativeThemeHost>
    </View>
  );
}
