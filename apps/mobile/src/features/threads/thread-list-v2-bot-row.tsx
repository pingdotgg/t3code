import type { EnvironmentBot } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { Bot } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { memo } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import {
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
  getThreadListV2RowAppearance,
  selectedThreadRowColors,
} from "./thread-list-v2-row-appearance";
import type { ThreadListV2BotListItem } from "./threadListV2";

// The web sidebar's avatar palette and hash, so a bot keeps its colour across clients.
const AVATAR_COLORS = [
  "#0284c7",
  "#059669",
  "#7c3aed",
  "#d97706",
  "#e11d48",
  "#0d9488",
  "#4f46e5",
  "#ea580c",
];

function avatarColor(botId: string): string {
  let hash = 0;
  for (const char of botId) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}

function BotAvatar(props: {
  readonly bot: Pick<Bot, "id" | "name">;
  readonly size: number;
  readonly ringColor?: string;
}) {
  return (
    <View
      className="items-center justify-center rounded-full"
      style={{
        width: props.size,
        height: props.size,
        backgroundColor: avatarColor(props.bot.id),
        ...(props.ringColor ? { borderWidth: 2, borderColor: props.ringColor } : {}),
      }}
    >
      <Text
        className="font-t3-bold text-white"
        style={{ fontSize: props.size * 0.42, lineHeight: props.size * 0.6 }}
      >
        {[...props.bot.name][0]?.toUpperCase()}
      </Text>
    </View>
  );
}

const AVATAR_SIZE = 36;

function BotRowAvatar(props: {
  readonly bot: Bot;
  readonly members: readonly Bot[] | null;
  readonly surfaceColor: string;
}) {
  const shown = props.members?.slice(0, 2) ?? [];
  if (shown.length === 0) return <BotAvatar bot={props.bot} size={AVATAR_SIZE} />;
  const memberSize = AVATAR_SIZE * 0.7;
  return (
    <View style={{ width: AVATAR_SIZE, height: AVATAR_SIZE }}>
      {shown.map((member, index) => (
        <View
          key={member.id}
          className="absolute"
          style={index === 0 ? { top: 0, left: 0 } : { right: 0, bottom: 0 }}
        >
          <BotAvatar bot={member} size={memberSize} ringColor={props.surfaceColor} />
        </View>
      ))}
    </View>
  );
}

/** A bot or group chat above the thread list: tap opens its chat, long-press starts a new one. */
export const ThreadListV2BotRow = memo(function ThreadListV2BotRow(props: {
  readonly item: ThreadListV2BotListItem;
  readonly selected: boolean;
  readonly pane?: "screen" | "sidebar";
  readonly onOpenBotChat: (entry: EnvironmentBot, chat: EnvironmentThreadShell | null) => void;
  readonly onNewBotChat: (entry: EnvironmentBot, chat: EnvironmentThreadShell | null) => void;
}) {
  const gt = useGT();
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const { item, selected } = props;
  const { bot } = item.entry;
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, selected);
  const role = bot.role.trim();
  // Shell rows carry no message bodies, so the chat's generated title stands in for a preview.
  const preview =
    item.chat !== null && item.chat.latestUserMessageAt !== null
      ? item.chat.title
      : item.members !== null
        ? gt`Group chat`
        : gt`No messages yet`;
  const unread = item.unread && !selected;
  const foreground = selected
    ? selectedThreadRowColors.foregroundClassName
    : rowAppearance.foregroundClassName;
  const muted = selected
    ? selectedThreadRowColors.mutedForegroundClassName
    : rowAppearance.mutedForegroundClassName;
  const newChatLabel = gt`New chat with ${{ bot: bot.name }}`;
  const rowContent = (
    <View className="flex-row items-center gap-3">
      <BotRowAvatar
        bot={bot}
        members={item.members}
        surfaceColor={rowAppearance.providerIconSurfaceColor}
      />
      <View className="min-w-0 flex-1">
        <View className="flex-row items-baseline gap-1.5">
          <Text numberOfLines={1} className={cn("shrink text-base font-t3-medium", foreground)}>
            {bot.name}
          </Text>
          <Text numberOfLines={1} className={cn("flex-1 text-xs", muted)}>
            {role === "" ? "" : `· ${role}`}
          </Text>
          {item.timeLabel !== "" ? (
            <Text
              className={cn(
                "text-xs tabular-nums",
                selected ? muted : rowAppearance.tertiaryForegroundClassName,
              )}
            >
              {item.timeLabel}
            </Text>
          ) : null}
        </View>
        <View className="mt-0.5 flex-row items-center gap-1.5">
          <Text numberOfLines={1} className={cn("flex-1 text-sm", unread ? foreground : muted)}>
            {preview}
          </Text>
          {unread ? <View className="size-2 rounded-full bg-primary" /> : null}
        </View>
      </View>
    </View>
  );
  return (
    <Menu
      actions={[{ id: "new-chat", title: newChatLabel, image: "square.and.pencil" }]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "new-chat") props.onNewBotChat(item.entry, item.chat);
      }}
      shouldOpenOnLongPress
    >
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[bot.name, role, unread ? gt`Unread` : "", preview]
          .filter((part) => part !== "")
          .join(", ")}
        accessibilityHint={gt`Opens the chat. Touch and hold for a new chat.`}
        accessibilityState={{ selected }}
        accessibilityActions={[{ name: "new-chat", label: newChatLabel }]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "new-chat")
            props.onNewBotChat(item.entry, item.chat);
        }}
        className={rowAppearance.className}
        interactionClassName={rowAppearance.interactionClassName}
        interactionOpacity={rowAppearance.interactionOpacity}
        onPress={() => props.onOpenBotChat(item.entry, item.chat)}
        style={rowAppearance.cardStyle}
      >
        {sidebarPane ? (
          rowContent
        ) : (
          <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{rowContent}</View>
        )}
      </RowPressable>
    </Menu>
  );
});
