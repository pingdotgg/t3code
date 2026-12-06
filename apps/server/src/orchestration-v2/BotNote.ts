import { type Bot, type Bots, isGroupBot, resolveSpeakingBot } from "@t3tools/contracts";

// Bounds the prompt for users with many bots; the rest stay reachable by name.
const MAX_LISTED_BOTS = 12;

const describe = (bot: Bot) =>
  bot.role.trim() === "" ? bot.name : `${bot.name} (${bot.role.trim()})`;

/** Who the model is in a bot's chat, sent ahead of each prompt; empty outside a known bot's chat. */
export function botNote(bots: Bots, botId: string | null | undefined): string {
  const resolved = resolveSpeakingBot(bots, botId);
  if (resolved === null) return "";
  const { chat, speaker } = resolved;
  const role = speaker.role.trim();
  const you =
    role === "" ? `You are ${speaker.name}` : `You are ${speaker.name}, the user's ${role}`;
  let lines: string[];
  if (isGroupBot(chat)) {
    const members = (chat.members ?? [])
      .map((id) => bots.find((bot) => bot.id === id))
      .filter((bot): bot is Bot => bot !== undefined && bot.id !== speaker.id && !isGroupBot(bot))
      .slice(0, MAX_LISTED_BOTS);
    const purpose = chat.role.trim() === "" ? "" : ` about ${chat.role.trim()}`;
    lines = [
      `${you}, leading the "${chat.name}" group chat${purpose}${members.length === 0 ? "." : ` with ${members.map(describe).join(", ")}.`}`,
      "Hand members their parts with `t3_bot_message`, and tell the user what they report back.",
    ];
  } else {
    const others = bots.filter((bot) => bot.id !== speaker.id).slice(0, MAX_LISTED_BOTS);
    lines = [
      `${you}. This is your ongoing chat with them.`,
      ...(others.length === 0
        ? []
        : [`You can message ${others.map(describe).join(", ")} with \`t3_bot_message\`.`]),
    ];
  }
  return [
    ...lines,
    "When another bot messages you, reply in its thread with `t3_thread_send` once you finish.",
    "Read your notes from earlier chats with `t3_bot_notes` when this work may build on them, and save what a later chat should know.",
  ].join(" ");
}
