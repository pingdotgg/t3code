import type { BotSummary } from "@t3tools/contracts";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import {
  BOT_STATUS_DOT_CLASSES,
  botAvatarInitials,
  botAvatarTintHex,
  resolveBotDisplayStatus,
} from "./botsModel";

export function BotAvatar(props: {
  readonly bot: Pick<BotSummary, "id" | "name" | "handle" | "avatar" | "activity" | "archivedAt">;
  readonly size?: number;
  readonly showStatusDot?: boolean;
}) {
  const size = props.size ?? 38;
  const tint = botAvatarTintHex(props.bot);
  const emoji = props.bot.avatar.kind === "emoji" ? props.bot.avatar.value.trim() : "";
  const initials = botAvatarInitials(props.bot);
  const dotSize = Math.max(9, Math.round(size * 0.28));
  const status = resolveBotDisplayStatus(props.bot);

  return (
    <View style={{ width: size, height: size }} className="relative items-center justify-center">
      <View
        style={{
          width: size,
          height: size,
          borderRadius: Math.round(size * 0.34),
          backgroundColor: `${tint}22`,
          borderColor: `${tint}55`,
          borderWidth: 1,
        }}
        className="items-center justify-center"
      >
        {emoji ? (
          <Text style={{ fontSize: Math.round(size * 0.48) }}>{emoji}</Text>
        ) : props.bot.avatar.kind === "monogram" ? (
          <Text style={{ color: tint, fontSize: Math.round(size * 0.36) }} className="font-t3-bold">
            {initials}
          </Text>
        ) : (
          <SymbolView name="robot" size={Math.round(size * 0.52)} tintColor={tint} />
        )}
      </View>
      {props.showStatusDot ? (
        <View
          style={{
            width: dotSize,
            height: dotSize,
            borderRadius: dotSize / 2,
          }}
          className={cn(
            "absolute -right-0.5 -bottom-0.5 border-2 border-grouped-card",
            BOT_STATUS_DOT_CLASSES[status],
          )}
        />
      ) : null}
    </View>
  );
}
