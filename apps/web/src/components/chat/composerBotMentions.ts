import {
  formatComposerBotMention,
  rankComposerBotMentions,
} from "@t3tools/client-runtime/state/bots";
import { BOT_MENTION_KIND, type BotSummary } from "@t3tools/contracts";

import type { ComposerCommandItem } from "./ComposerCommandMenu";

export type ComposerBotCommandItem = Extract<ComposerCommandItem, { type: "bot" }>;

export function matchComposerBotItems(input: {
  readonly bots: ReadonlyArray<BotSummary>;
  readonly query: string;
  readonly limit?: number;
}): ReadonlyArray<ComposerBotCommandItem> {
  if (input.bots.length === 0) return [];
  const ranked = rankComposerBotMentions(input.bots, input.query, {
    includeArchived: false,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
  return ranked.map((bot) => ({
    id: `${BOT_MENTION_KIND}:${bot.id}`,
    type: "bot" as const,
    mentionKind: BOT_MENTION_KIND,
    botId: bot.id,
    handle: bot.handle,
    name: bot.name,
    avatar: bot.avatar,
    activity: bot.activity,
    label: formatComposerBotMention(bot.handle),
    description: bot.description ? `${bot.name} · ${bot.description}` : bot.name,
  }));
}
