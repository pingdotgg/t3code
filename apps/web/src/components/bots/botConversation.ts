import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export type BotConversation = Pick<
  Bot,
  "id" | "name" | "avatar" | "avatarColor" | "avatarCharacter" | "modelSelection" | "enabled"
> &
  Partial<Pick<Bot, "toolPolicy">>;

export function botAvatarProps(bot: BotConversation, environmentId: EnvironmentId) {
  return { seed: bot.id, avatar: bot.avatar, enabled: bot.enabled, bot, environmentId };
}
