import type { ReactNode } from "react";
import { Platform } from "nitro-ui-core";
import { Text } from "nitro-ui-renderer";

import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";

const MIN_TAP_SIZE = Platform.OS === "android" ? 48 : 44;

/** Keep the 44 pt glass separate from Android's larger touch target. */
export function ThreadPill(props: {
  readonly leading: ReactNode;
  readonly label: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        minWidth: MIN_TAP_SIZE,
        minHeight: MIN_TAP_SIZE,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 1,
      }}
      style={{ cornerRadius: MIN_TAP_SIZE / 2 }}
    >
      <GlassSurface
        cornerRadius={22}
        interactive
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        {props.leading}
        <Text
          fontSize={size("caption")}
          fontWeight="medium"
          color={theme.foreground}
          textAlign="center"
          layout={{ flexShrink: 1 }}
        >
          {props.label}
        </Text>
      </GlassSurface>
    </Pressable>
  );
}
