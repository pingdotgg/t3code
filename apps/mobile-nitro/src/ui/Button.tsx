import { Text, View } from "nitro-ui-renderer";

import { Icon } from "./Icon.tsx";
import { MenuOverlay } from "./MenuButton.tsx";
import { type Theme, useTheme } from "./theme.ts";

export type ButtonTone = "primary" | "secondary" | "danger" | "text" | "contrast";

const NOOP_SELECT = () => {};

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
  readonly fullWidth?: boolean;
  readonly compact?: boolean;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const colors = toneColors(theme, props.tone ?? "secondary");
  const background = disabled ? theme.subtleStrong : colors.background;
  const foreground = disabled ? theme.muted : colors.foreground;
  return (
    <View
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
      {props.icon ? <Icon name={props.icon} size={18} color={foreground} /> : null}
      <Text
        fontSize={16}
        fontWeight="medium"
        color={foreground}
        textAlign="center"
        numberOfLines={1}
        iosRenderer="core-text"
        layout={{ flexShrink: 1 }}
      >
        {props.label}
      </Text>
      {disabled ? null : (
        <MenuOverlay
          items={[]}
          onSelect={NOOP_SELECT}
          onPress={props.onPress}
          accessibilityTitle={props.label}
        />
      )}
    </View>
  );
}
