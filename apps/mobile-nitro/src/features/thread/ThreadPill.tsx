import { Text } from "nitro-ui-renderer";

import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";

/** apps/mobile's status pill above the composer: 44 pt tall, only its label follows the text size. */
export function ThreadPill(props: {
  readonly icon: string;
  readonly label: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <Pressable onPress={props.onPress}>
      <GlassSurface
        cornerRadius={22}
        interactive
        layout={{
          height: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        <Icon name={props.icon} size={13} color={theme.foreground} />
        <Text fontSize={size("caption")} fontWeight="medium" color={theme.foreground}>
          {props.label}
        </Text>
      </GlassSurface>
    </Pressable>
  );
}
