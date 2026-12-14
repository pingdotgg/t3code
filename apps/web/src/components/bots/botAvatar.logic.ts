import { BOT_AVATAR_IDS, BotAvatarColor, type BotAvatarId } from "@t3tools/contracts";

export const BOT_COLORS = {
  rose: "#ff8085",
  peach: "#ffa36e",
  honey: "#ffce54",
  lime: "#bddd5e",
  mint: "#62da9c",
  aqua: "#52d9d8",
  sky: "#6ebcff",
  iris: "#9299ff",
  lilac: "#c59aff",
  pink: "#ff9ed1",
} satisfies Record<BotAvatarColor, string>;

const colors = BotAvatarColor.literals;

function hashBotKey(key: string): number {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function resolveBotAvatarId(
  avatar: BotAvatarId | null | undefined,
  seed: string,
): BotAvatarId {
  if (avatar != null && BOT_AVATAR_IDS.includes(avatar)) return avatar;
  // Keep the original eight-way assignment for bots without an explicit mascot.
  return BOT_AVATAR_IDS[hashBotKey(seed) % 8]!;
}

export function resolveBotAvatarColor(color: BotAvatarColor | null | undefined, seed: string) {
  if (color != null && Object.hasOwn(BOT_COLORS, color)) return color;
  return colors[(hashBotKey(seed) >>> 8) % colors.length]!;
}

export function botProviderAccent(driver: string | null | undefined) {
  switch (driver) {
    case "anthropic":
    case "claude":
    case "claudeAgent":
      return "sun";
    case "openai":
    case "codex":
      return "flower";
    case "google":
    case "gemini":
    case "antigravity":
      return "fourPointStar";
    default:
      return "dot";
  }
}
