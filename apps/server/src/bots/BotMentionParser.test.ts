import { BOT_HANDLE_PATTERN } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { extractBotMentions, normalizeBotHandle } from "./BotMentionParser.ts";

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("BotMentionParser property & edge-case tests", () => {
  it("ignores emails, inline code, fenced code blocks, doubled @@, and >32-char handles", () => {
    const input = [
      "Contact dev@example.com or first.last+tag@sub.domain.org.",
      "Do not trigger on `@inline-bot` or ``@double-inline``.",
      "```ts",
      "const mention = '@fenced-bot';",
      "@another-fenced",
      "```",
      "~~~md",
      "@tilde-fenced",
      "~~~",
      "Skip @@double-at and @this-handle-is-definitely-way-longer-than-thirty-two-chars.",
      "Route to @Reviewer, then @deploy_bot, and again @reviewer! 🚀@emoji-prefix (@paren-bot).",
    ].join("\n");

    assert.deepEqual(extractBotMentions(input), [
      "reviewer",
      "deploy_bot",
      "emoji-prefix",
      "paren-bot",
    ]);
  });

  it("fuzzes 400 generated texts preserving lowercase, deduplication, and strict handle validity", () => {
    const rand = mulberry32(0x5eed1234);
    const alphabet = [
      "a",
      "b",
      "Z",
      "0",
      "9",
      "-",
      "_",
      "@",
      ".",
      " ",
      "\n",
      "`",
      "~",
      ",",
      "(",
      ")",
      "🚀",
      "🔥",
    ];
    for (let trial = 0; trial < 400; trial += 1) {
      const len = 1 + Math.floor(rand() * 140);
      let text = "";
      for (let i = 0; i < len; i += 1) {
        text += alphabet[Math.floor(rand() * alphabet.length)]!;
      }
      const mentions = extractBotMentions(text);
      const unique = new Set(mentions);
      assert.equal(unique.size, mentions.length, "Mentions must be deduplicated");
      for (const handle of mentions) {
        assert.equal(handle, handle.toLowerCase(), "Handles must be lowercase");
        assert.isAtMost(handle.length, 32);
        assert.isTrue(BOT_HANDLE_PATTERN.test(handle), `Invalid handle emitted: ${handle}`);
      }
    }
  });

  it("normalizeBotHandle is idempotent and always produces empty or valid handle", () => {
    const samples = [
      "Dr. Eggbot!",
      "  Release-Manager_2026  ",
      "Árvore Café 🤖",
      "---___---",
      "A".repeat(80),
      "123-bot",
      "",
    ];
    for (const sample of samples) {
      const once = normalizeBotHandle(sample);
      const twice = normalizeBotHandle(once);
      assert.equal(twice, once);
      if (once.length > 0) {
        assert.isTrue(BOT_HANDLE_PATTERN.test(once));
      }
    }
  });
});
