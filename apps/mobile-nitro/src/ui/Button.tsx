import type { SurfaceTokens } from "@t3tools/shared/mobileSurfaceStyle";
import { Text } from "nitro-ui-renderer";

import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { SurfaceFrame } from "./SurfaceFrame.tsx";
import { type Theme, useTheme } from "./theme.ts";

export type ButtonTone = "primary" | "secondary" | "danger" | "text" | "contrast";

function framedTone(
  theme: Theme,
  tone: ButtonTone,
): { readonly tokens: SurfaceTokens; readonly foreground: string } | null {
  switch (tone) {
    case "primary":
      return {
        tokens: theme.surfaceTokens.lit,
        foreground: theme.surfaceTokens.litForegroundColor,
      };
    case "secondary":
      return {
        tokens: theme.surfaceTokens.raised,
        foreground: theme.surfaceTokens.raisedForegroundColor,
      };
    case "danger":
      return {
        tokens: theme.surfaceTokens.destructive,
        foreground: theme.surfaceTokens.destructiveForegroundColor,
      };
    case "text":
    case "contrast":
      return null;
  }
}

function flatToneColors(theme: Theme, tone: ButtonTone) {
  switch (tone) {
    case "contrast":
      return { background: theme.foreground, foreground: theme.screen };
    case "text":
      return { background: undefined, foreground: theme.primaryText };
    case "primary":
      return { background: theme.primary, foreground: theme.primaryForeground };
    case "secondary":
      return { background: theme.secondaryButton, foreground: theme.secondaryButtonForeground };
    case "danger":
      return { background: theme.dangerBackground, foreground: theme.danger };
  }
}

/** apps/mobile's Button: a 44 pt capsule in one of its tones, muted while disabled. */
export function Button(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly tone?: ButtonTone;
  readonly icon?: string;
  readonly disabled?: boolean;
  readonly fullWidth?: boolean;
  readonly compact?: boolean;
}) {
  const theme = useTheme();
  const tone = props.tone ?? "secondary";
  const disabled = props.disabled === true;
  const minHeight = props.compact ? 40 : 44;
  const horizontalPadding = props.compact ? 20 : 24;
  const cornerRadius = minHeight / 2;
  const framed = disabled ? null : framedTone(theme, tone);

  if (framed !== null) {
    return (
      <Pressable
        onPress={props.onPress}
        layout={{ alignSelf: props.fullWidth ? "stretch" : "flex-start" }}
      >
        <SurfaceFrame
          tokens={framed.tokens}
          cornerRadius={cornerRadius}
          contentLayout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            minHeight,
            paddingLeft: horizontalPadding,
            paddingRight: horizontalPadding,
          }}
        >
          {props.icon ? <Icon name={props.icon} size={18} color={framed.foreground} /> : null}
          <Text
            fontSize={16}
            fontWeight="medium"
            color={framed.foreground}
            textAlign="center"
            layout={{ flexShrink: 1 }}
          >
            {props.label}
          </Text>
        </SurfaceFrame>
      </Pressable>
    );
  }

  const colors = flatToneColors(theme, tone);
  const background =
    tone === "text" ? undefined : disabled ? theme.subtleStrong : colors.background;
  const foreground = disabled ? theme.muted : colors.foreground;
  return (
    <Pressable
      onPress={() => {
        if (!disabled) props.onPress();
      }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        minHeight,
        paddingLeft: horizontalPadding,
        paddingRight: horizontalPadding,
        alignSelf: props.fullWidth ? "stretch" : "flex-start",
      }}
      style={background === undefined ? {} : { background, cornerRadius }}
    >
      {props.icon ? <Icon name={props.icon} size={18} color={foreground} /> : null}
      <Text
        fontSize={16}
        fontWeight="medium"
        color={foreground}
        textAlign="center"
        layout={{ flexShrink: 1 }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
