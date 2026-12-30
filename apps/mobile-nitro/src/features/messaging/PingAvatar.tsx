import { Text, View } from "nitro-ui-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";

export interface PingAvatarFace {
  readonly initials: string;
  readonly color: number;
  readonly picture: string | undefined;
  readonly bot: boolean;
  readonly online?: boolean;
}

/**
 * A person's photo (TruSphere first), a bot glyph, or a channel's #. Initials sit under the
 * photo, so a link that fails to load (signed links expire) still shows them.
 */
export function PingAvatar({
  avatar,
  channel = false,
  size,
}: {
  readonly avatar: PingAvatarFace;
  readonly channel?: boolean;
  readonly size: number;
}) {
  const theme = useTheme();
  const colors = [theme.primary, "#0f766e", "#6d28d9", "#c2410c"];
  const dot = Math.round(size / 4);
  return (
    <View
      layout={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
      style={{
        background: channel ? theme.subtle : colors[avatar.color % colors.length]!,
        cornerRadius: size / 2,
      }}
    >
      {channel ? (
        <Text fontSize={Math.round(size * 0.48)} color={theme.muted}>
          #
        </Text>
      ) : avatar.bot ? (
        <Icon name="cpu" size={Math.round(size / 2)} color={theme.primaryForeground} />
      ) : (
        <Text fontSize={Math.round(size * 0.35)} color={theme.primaryForeground}>
          {avatar.initials}
        </Text>
      )}
      {!channel && !avatar.bot && avatar.picture ? (
        <View layout={{ position: "absolute", left: 0, top: 0 }}>
          <RemoteImage url={avatar.picture} size={size} />
        </View>
      ) : null}
      {avatar.online ? (
        <View
          layout={{ position: "absolute", right: 0, bottom: 0, width: dot, height: dot }}
          style={{ background: "#10b981", cornerRadius: dot / 2 }}
        />
      ) : null}
    </View>
  );
}
