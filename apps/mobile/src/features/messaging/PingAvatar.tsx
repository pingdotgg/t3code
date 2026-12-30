import { useState } from "react";
import { Image, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { PRESENCE_DOT_CLASS } from "./MessagingConversationHeader";

const COLORS = [
  "bg-primary",
  "bg-teal-700",
  "bg-violet-700",
  "bg-orange-700",
  "bg-indigo-600",
  "bg-cyan-700",
];

const SIZES = {
  list: { frame: "size-11", text: "text-sm", symbol: 23 },
  message: { frame: "size-9", text: "text-xs", symbol: 19 },
} as const;

export interface PingAvatarFace {
  readonly initials: string;
  readonly color: number;
  readonly picture: string | undefined;
  readonly bot: boolean;
  readonly online?: boolean;
}

/** A person's photo (TruSphere first), initials on their colour, a bot glyph, or a channel's #. */
export function PingAvatar({
  avatar,
  channel = false,
  size,
}: {
  readonly avatar: PingAvatarFace;
  readonly channel?: boolean;
  readonly size: keyof typeof SIZES;
}) {
  const [failed, setFailed] = useState<string>();
  const dims = SIZES[size];
  return (
    <View
      className={cn(
        "items-center justify-center rounded-full",
        dims.frame,
        channel ? "bg-grouped-card" : COLORS[avatar.color % COLORS.length],
      )}
    >
      {channel ? (
        <Text className="text-xl text-foreground-secondary">#</Text>
      ) : avatar.bot ? (
        <SymbolView
          name="robot"
          size={dims.symbol}
          tintColorClassName="accent-primary-foreground"
        />
      ) : avatar.picture && avatar.picture !== failed ? (
        <Image
          source={{ uri: avatar.picture }}
          className={cn("rounded-full", dims.frame)}
          onError={() => setFailed(avatar.picture)}
        />
      ) : (
        <Text
          numberOfLines={1}
          maxFontSizeMultiplier={1.3}
          className={cn("font-t3-bold text-primary-foreground", dims.text)}
        >
          {avatar.initials}
        </Text>
      )}
      {avatar.online ? (
        <View
          className={cn(
            "absolute bottom-0 right-0 size-3 rounded-full border-2 border-screen",
            PRESENCE_DOT_CLASS.online,
          )}
        />
      ) : null}
    </View>
  );
}
