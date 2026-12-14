import { expect, it } from "vite-plus/test";
import { botProviderAccent, resolveBotAvatarColor, resolveBotAvatarId } from "./botAvatar.logic";

it("keeps a legacy bot’s assigned mascot and color until a user picks replacements", () => {
  const seed = "bot:legacy";
  expect(resolveBotAvatarId(undefined, seed)).toBe("nova");
  expect(resolveBotAvatarId("moss", seed)).toBe("moss");
  expect(resolveBotAvatarId("folio", seed)).toBe("folio");
  expect(resolveBotAvatarColor(undefined, seed)).toBe("rose");
  expect(resolveBotAvatarColor("sky", seed)).toBe("sky");
  expect(resolveBotAvatarColor(null, seed)).toBe("rose");
});

it("groups drivers by provider without assuming the brand of compatible endpoints", () => {
  expect(["claudeAgent", "anthropic"].map(botProviderAccent)).toEqual(["sun", "sun"]);
  expect(["codex", "openai"].map(botProviderAccent)).toEqual(["flower", "flower"]);
  expect(["gemini", "google", "antigravity"].map(botProviderAccent)).toEqual([
    "fourPointStar",
    "fourPointStar",
    "fourPointStar",
  ]);
  expect(["openaiCompatible", undefined].map(botProviderAccent)).toEqual(["dot", "dot"]);
});
