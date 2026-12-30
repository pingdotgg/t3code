import type { PingEmoji, PingRegistration } from "@t3tools/contracts/pingAdmin";
import type { TeamRelayChatChannel } from "@t3tools/contracts/teamRelayChat";

export const pingRepliesOnly = (channel: TeamRelayChatChannel | undefined) =>
  channel?.posting === "admins" && !channel.admin;

export function pingEmojiMatches(emoji: ReadonlyArray<PingEmoji>, query: string, limit: number) {
  const prefix = query.trim().toLowerCase().replace(/^:|:$/g, "");
  return emoji
    .filter((e) => e.name.startsWith(prefix))
    .slice(0, limit)
    .map(({ name }) => ({ alias: name, emoji: ":" + name + ":" }));
}

export function pingEmojiIn(text: string, catalog: ReadonlyMap<string, PingEmoji>) {
  if (!catalog.size || !text.includes(":")) return [];
  const found = new Set<PingEmoji>();
  for (const match of text.matchAll(/:([a-z0-9_+-]{2,32}):/g)) {
    const item = catalog.get(match[1]!);
    if (item) found.add(item);
  }
  return [...found];
}

// Keep built-in names reserved even where a particular command is unavailable.
const builtins = new Set([
  "remind",
  "status",
  "away",
  "active",
  "dnd",
  "topic",
  "rename",
  "invite",
  "leave",
  "archive",
  "msg",
  "dm",
  "search",
  "saved",
  "drafts",
  "mentions",
  "huddle",
  "shrug",
  "me",
  "collapse",
  "expand",
  "summarize",
  "shortcuts",
  "help",
]);

export function pingBotCommands(registrations: ReadonlyArray<PingRegistration> | undefined) {
  return (registrations ?? []).flatMap(({ bot, commands }) =>
    commands
      .filter(
        (command, index) =>
          !builtins.has(command.name) &&
          commands.findIndex((other) => other.name === command.name) === index,
      )
      .map((command) => ({
        ...command,
        bot,
        id: "bot:" + bot + ":" + command.name,
        sends: true,
      })),
  );
}
