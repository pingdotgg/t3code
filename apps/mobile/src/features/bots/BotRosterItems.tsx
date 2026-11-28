import type { BotProfile } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { BotAvatar } from "./BotAvatar";

function UnreadDot() {
  return <View className="size-2.5 rounded-full bg-primary" />;
}

function useBotAccessibilityLabel(bot: BotProfile) {
  const gt = useGT();
  return [
    bot.name,
    bot.isPrimary ? gt("Primary bot") : null,
    bot.unread ? gt("Unread", { $context: "bot has unread messages" }) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** A pinned bot: a rounded dark tile with its face and name. */
function BotTile(props: {
  readonly bot: BotProfile;
  readonly busy: boolean;
  readonly onPress: () => void;
}) {
  const label = useBotAccessibilityLabel(props.bot);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy: props.busy }}
      disabled={props.busy}
      onPress={props.onPress}
      className="w-26 items-center gap-2 rounded-2xl border-continuous bg-grouped-card px-2 pb-2.5 pt-3 active:opacity-70"
    >
      <View>
        <BotAvatar avatar={props.bot.avatar} size={48} primary={props.bot.isPrimary} />
        {props.bot.unread ? (
          <View className="absolute -right-0.5 -top-0.5 rounded-full border-2 border-screen">
            <UnreadDot />
          </View>
        ) : null}
      </View>
      <Text className="text-center font-t3-medium text-xs text-foreground" numberOfLines={2}>
        {props.bot.name}
      </Text>
    </Pressable>
  );
}

export function BotPinnedRow(props: {
  readonly bots: ReadonlyArray<BotProfile>;
  readonly busyBotId: string | null;
  readonly onOpen: (bot: BotProfile) => void;
}) {
  if (props.bots.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="gap-2.5 px-1"
    >
      {props.bots.map((bot) => (
        <BotTile
          key={bot.id}
          bot={bot}
          busy={props.busyBotId === bot.id}
          onPress={() => props.onOpen(bot)}
        />
      ))}
    </ScrollView>
  );
}

export function BotRow(props: {
  readonly bot: BotProfile;
  readonly busy: boolean;
  readonly separated: boolean;
  readonly onPress: () => void;
}) {
  const label = useBotAccessibilityLabel(props.bot);
  const subtitle = props.bot.description.trim();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={subtitle ? `${label}, ${subtitle}` : label}
      accessibilityState={{ busy: props.busy }}
      disabled={props.busy}
      onPress={props.onPress}
      className={`min-h-16 flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle ${
        props.separated ? "border-t border-border-subtle" : ""
      }`}
    >
      <BotAvatar avatar={props.bot.avatar} size={40} primary={props.bot.isPrimary} />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
          {props.bot.name}
        </Text>
        {subtitle ? (
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {props.bot.unread ? <UnreadDot /> : null}
    </Pressable>
  );
}
