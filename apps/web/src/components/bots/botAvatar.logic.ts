import { BOT_AVATAR_IDS, BotAvatarColor, type BotAvatarId } from "@t3tools/contracts/bots";
import { msg } from "gt-react";

import * as Art from "./BotCharacterArt";

export const BOT_CHARACTERS = {
  pip: { name: "Pip", label: msg("Robot"), legacyAvatar: "pip", component: Art.Pip },
  ember: { name: "Ember", label: msg("Coffee mug"), legacyAvatar: "ember", component: Art.Ember },
  moss: { name: "Moss", label: msg("Plant pot"), legacyAvatar: "moss", component: Art.Moss },
  nova: { name: "Nova", label: msg("Rocket"), legacyAvatar: "nova", component: Art.Nova },
  bolt: { name: "Bolt", label: msg("Light bulb"), legacyAvatar: "bolt", component: Art.Bolt },
  coral: { name: "Coral", label: msg("Heart"), legacyAvatar: "coral", component: Art.Coral },
  frost: { name: "Frost", label: msg("Ghost"), legacyAvatar: "frost", component: Art.Frost },
  terry: { name: "Terry", label: msg("Toolbox"), legacyAvatar: "terry", component: Art.Terry },
  folio: { name: "Folio", label: msg("Notebook"), legacyAvatar: "terry", component: Art.Folio },
  tally: { name: "Tally", label: msg("Calculator"), legacyAvatar: "pip", component: Art.Tally },
  echo: { name: "Echo", label: msg("Headphones"), legacyAvatar: "frost", component: Art.Echo },
  toast: { name: "Toast", label: msg("Butter toast"), legacyAvatar: "ember", component: Art.Toast },
  blaze: {
    name: "Blaze",
    label: msg("Barbecue grill"),
    legacyAvatar: "ember",
    component: Art.Blaze,
  },
  scout: { name: "Scout", label: msg("Thermos"), legacyAvatar: "ember", component: Art.Scout },
  buoy: { name: "Buoy", label: msg("Fishing bobber"), legacyAvatar: "coral", component: Art.Buoy },
  axle: { name: "Axle", label: msg("Pickup truck"), legacyAvatar: "terry", component: Art.Axle },
  ace: { name: "Ace", label: msg("Baseball cap"), legacyAvatar: "moss", component: Art.Ace },
  dunk: { name: "Dunk", label: msg("Basketball"), legacyAvatar: "bolt", component: Art.Dunk },
  flex: { name: "Flex", label: msg("Weightlifter"), legacyAvatar: "terry", component: Art.Flex },
  riff: { name: "Riff", label: msg("Guitar amp"), legacyAvatar: "terry", component: Art.Riff },
  pixel: {
    name: "Pixel",
    label: msg("Game controller"),
    legacyAvatar: "pip",
    component: Art.Pixel,
  },
  titan: { name: "Titan", label: msg("Rocket robot"), legacyAvatar: "nova", component: Art.Titan },
} as const satisfies Record<
  string,
  {
    name: string;
    label: string;
    legacyAvatar: BotAvatarId;
    component: typeof Art.Pip;
  }
>;

export type BotCharacterId = keyof typeof BOT_CHARACTERS;
export const BOT_CHARACTER_IDS = Object.keys(BOT_CHARACTERS) as BotCharacterId[];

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

export function resolveBotCharacter({
  avatarCharacter,
  avatar,
  botId,
}: {
  avatarCharacter?: string | null | undefined;
  avatar?: BotAvatarId | null | undefined;
  botId: string;
}): BotCharacterId {
  if (avatarCharacter && Object.hasOwn(BOT_CHARACTERS, avatarCharacter)) {
    return avatarCharacter as BotCharacterId;
  }
  if (avatar != null && BOT_AVATAR_IDS.includes(avatar)) return avatar;
  // Keep the original eight-way assignment for bots without an explicit mascot.
  return BOT_AVATAR_IDS[hashBotKey(botId) % BOT_AVATAR_IDS.length]!;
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
      return "monochromeFlower";
    case "google":
    case "gemini":
    case "antigravity":
      return "blueSpark";
    case "cursor":
      return "pointer";
    case "opencode":
      return "terminal";
    case "kiro":
      return "violetGhost";
    case "muse":
      return "blueWave";
    case "grok":
    case "xai":
      return "slash";
    case "pi":
      return "arch";
    case "fx":
      return "bolt";
    case "openrouter":
      return "fork";
    case "ollama":
      return "ears";
    default:
      return "dot";
  }
}
