import type { Bot, EnvironmentId } from "@t3tools/contracts";

export type BotConversation = Pick<
  Bot,
  "id" | "name" | "avatar" | "avatarColor" | "avatarCharacter" | "modelSelection" | "enabled"
>;

export function botAvatarProps(bot: BotConversation, environmentId: EnvironmentId) {
  return { seed: bot.id, avatar: bot.avatar, enabled: bot.enabled, bot, environmentId };
}
