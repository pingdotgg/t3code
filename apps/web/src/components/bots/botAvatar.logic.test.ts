import { BOT_AVATAR_IDS } from "@t3tools/contracts/bots";
import { expect, it } from "vite-plus/test";
import {
  BOT_CHARACTERS,
  BOT_CHARACTER_IDS,
  botProviderAccent,
  resolveBotAvatarColor,
  resolveBotCharacter,
} from "./botAvatar.logic";

it("keeps a legacy bot’s assigned mascot and color until a user picks replacements", () => {
  const botId = "bot:legacy";
  expect(resolveBotCharacter({ botId })).toBe("nova");
  expect(resolveBotCharacter({ botId, avatarCharacter: "unknown" })).toBe("nova");
  for (const avatar of BOT_AVATAR_IDS) {
    expect(resolveBotCharacter({ botId, avatar, avatarCharacter: "unknown" })).toBe(avatar);
  }
  expect(resolveBotAvatarColor(undefined, botId)).toBe("rose");
  expect(resolveBotAvatarColor("sky", botId)).toBe("sky");
  expect(resolveBotAvatarColor(null, botId)).toBe("rose");
});

it("prefers a known character and keeps its fallback readable by older clients", () => {
  for (const avatarCharacter of BOT_CHARACTER_IDS) {
    const avatar = BOT_CHARACTERS[avatarCharacter].legacyAvatar;
    expect(BOT_AVATAR_IDS).toContain(avatar);
    expect(resolveBotCharacter({ botId: "bot:1", avatar, avatarCharacter })).toBe(avatarCharacter);
  }
});

it("groups drivers by provider without assuming the brand of compatible endpoints", () => {
  expect(["claudeAgent", "anthropic", "claude"].map(botProviderAccent)).toEqual([
    "sun",
    "sun",
    "sun",
  ]);
  expect(["codex", "openai"].map(botProviderAccent)).toEqual([
    "monochromeFlower",
    "monochromeFlower",
  ]);
  expect(["gemini", "google", "antigravity"].map(botProviderAccent)).toEqual([
    "blueSpark",
    "blueSpark",
    "blueSpark",
  ]);
  expect(
    ["cursor", "opencode", "kiro", "muse", "grok", "xai", "pi", "fx", "openrouter", "ollama"].map(
      botProviderAccent,
    ),
  ).toEqual([
    "pointer",
    "terminal",
    "violetGhost",
    "blueWave",
    "slash",
    "slash",
    "arch",
    "bolt",
    "fork",
    "ears",
  ]);
  expect(["openaiCompatible", "acpRegistry", "replay", undefined].map(botProviderAccent)).toEqual([
    "dot",
    "dot",
    "dot",
    "dot",
  ]);
});
