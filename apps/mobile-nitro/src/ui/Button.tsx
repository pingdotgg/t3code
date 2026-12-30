import { Text } from "nitro-ui-renderer";

import { ActivityIndicator } from "./ActivityIndicator.tsx";
import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { type Theme, useTheme } from "./theme.ts";

export type ButtonTone = "primary" | "secondary" | "danger" | "text" | "contrast";

function toneColors(theme: Theme, tone: ButtonTone) {
  switch (tone) {
    case "primary":
      return { background: theme.primary, foreground: theme.primaryForeground };
    case "secondary":
      return { background: theme.secondaryButton, foreground: theme.secondaryButtonForeground };
    case "danger":
      return { background: theme.dangerBackground, foreground: theme.danger };
    case "text":
      return { background: undefined, foreground: theme.primaryText };
    case "contrast":
      return { background: theme.foreground, foreground: theme.screen };
  }
}

/** apps/mobile's Button: a 44 pt capsule in one of its tones, muted while disabled. */
export function Button(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly tone?: ButtonTone;
  readonly icon?: string;
  readonly disabled?: boolean;
  /** Shows the platform spinner in place of the icon while the action is under way. */
  readonly loading?: boolean;
  readonly fullWidth?: boolean;
  readonly compact?: boolean;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const colors = toneColors(theme, props.tone ?? "secondary");
  const background = disabled ? theme.subtleStrong : colors.background;
  const foreground = disabled ? theme.muted : colors.foreground;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={disabled}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        minHeight: props.compact ? 40 : 44,
        paddingLeft: props.compact ? 20 : 24,
        paddingRight: props.compact ? 20 : 24,
        alignSelf: props.fullWidth ? "stretch" : "flex-start",
      }}
      style={{
        ...(background === undefined ? {} : { background, cornerRadius: 22 }),
        ...(disabled ? { opacity: 0.5 } : {}),
      }}
    >
      {props.loading === true ? (
        <ActivityIndicator layout={{ width: 18, height: 18 }} />
      ) : props.icon ? (
        <Icon name={props.icon} size={18} color={foreground} />
      ) : null}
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

/** The action at the end of a row: plain text, so the row stays the thing you read. */
export function RowButton(props: {
  readonly label: string;
  /** The one thing to do next, such as Sign in; the rest stays quiet. */
  readonly primary?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={disabled}
      layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 12 }}
      style={{ opacity: disabled ? 0.45 : 1 }}
    >
      <Text
        fontSize={15}
        color={props.primary === true ? theme.primaryText : theme.secondary}
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
