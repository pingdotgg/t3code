import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { DEFAULT_BASE_FONT_SIZE } from "../../state/preferences.logic.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { textRoleSize } from "../../ui/typography.ts";

export function ThreadPill(props: {
  readonly variant: "status" | "history";
  readonly icon: string;
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}) {
  const theme = useTheme();
  const { appearance } = useAppearanceTypography();
  const scale = appearance.baseFontSize / DEFAULT_BASE_FONT_SIZE;
  const status = props.variant === "status";
  const color = status
    ? theme.foreground
    : props.disabled
      ? theme.muted
      : theme.secondaryButtonForeground;
  const height = 44 * scale;
  const minTapSize = Platform.OS === "android" ? 48 : 44;
  const padding = (status ? 12 : 24) * scale;
  const layout = {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    minHeight: height,
    gap: 8 * scale,
    paddingLeft: padding,
    paddingRight: padding,
  } as const;
  const content = (
    <>
      <Icon name={props.icon} size={Math.round((status ? 13 : 18) * scale)} color={color} />
      <Text
        fontSize={textRoleSize(status ? "caption" : "body", appearance.baseFontSize)}
        fontWeight="medium"
        color={color}
        textAlign="center"
        layout={{ flexShrink: 1 }}
      >
        {props.label}
      </Text>
    </>
  );
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled === true}
      layout={{
        minWidth: minTapSize,
        minHeight: minTapSize,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 1,
      }}
      style={{ cornerRadius: Math.max(height, minTapSize) / 2 }}
    >
      {status ? (
        <GlassSurface interactive cornerRadius={height / 2} layout={layout}>
          {content}
        </GlassSurface>
      ) : (
        <View
          layout={layout}
          style={{
            background: props.disabled ? theme.subtleStrong : theme.secondaryButton,
            cornerRadius: height / 2,
            opacity: props.disabled ? 0.5 : 1,
          }}
        >
          {content}
        </View>
      )}
    </Pressable>
  );
}
