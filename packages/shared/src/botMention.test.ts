import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botMentionReceiptTurnItemId,
  messageMentionsBot,
  parseBotMentionReceiptMessageId,
  parseLeadingBotMention,
} from "./botMention.ts";
import {
  formatComposerContextHref,
  toKindScopedComposerContextId,
} from "./composerContextReferences.ts";
import { formatThreadLink } from "./threadLinks.ts";

const ENV_ID = EnvironmentId.make("env:local");
const BOT_THREAD_ID = ThreadId.make("bot:coord-1");

describe("botMention", () => {
  it("parses leading @<botName>, @bot, context chips, and thread links", () => {
    expect(
      parseLeadingBotMention({
        text: "  @七喜 帮我盯着这个 PR",
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toEqual({ remainder: "帮我盯着这个 PR" });

    expect(
      parseLeadingBotMention({
        text: "@七喜，看看 CI",
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toEqual({ remainder: "看看 CI" });

    expect(
      parseLeadingBotMention({
        text: "@bot",
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toEqual({ remainder: "" });

    const chipHref = formatComposerContextHref(
      "thread",
      toKindScopedComposerContextId("thread", BOT_THREAD_ID),
    );
    expect(
      parseLeadingBotMention({
        text: `[七喜](${chipHref}) 盯着这个会话`,
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toEqual({ remainder: "盯着这个会话" });

    const threadLink = formatThreadLink({ environmentId: ENV_ID, threadId: BOT_THREAD_ID }, "七喜");
    expect(
      parseLeadingBotMention({
        text: `${threadLink}: 帮我跟进发布`,
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toEqual({ remainder: "帮我跟进发布" });
  });

  it("distinguishes mid-message mentions and ignores non-mentions", () => {
    const midMessage = {
      text: "修复登录校验，@七喜 顺便盯着 CI",
      botName: "七喜",
      botThreadId: BOT_THREAD_ID,
      environmentId: ENV_ID,
    };
    expect(parseLeadingBotMention(midMessage)).toBeNull();
    expect(messageMentionsBot(midMessage)).toBe(true);

    expect(
      parseLeadingBotMention({
        text: "@botfoo check this",
        botName: "Bot",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toBeNull();

    for (const nonMention of [
      "@bot/core fails",
      "@bot.config.ts needs updating",
      "@bot-service crashed",
    ]) {
      expect(
        parseLeadingBotMention({
          text: nonMention,
          botName: "Bot",
          botThreadId: BOT_THREAD_ID,
          environmentId: ENV_ID,
        }),
      ).toBeNull();
      expect(
        messageMentionsBot({
          text: `Please inspect ${nonMention}`,
          botName: "Bot",
          botThreadId: BOT_THREAD_ID,
          environmentId: ENV_ID,
        }),
      ).toBe(false);
    }

    for (const nonMention of ["@七喜foo 看看", "@七喜酱 看看"]) {
      expect(
        parseLeadingBotMention({
          text: nonMention,
          botName: "七喜",
          botThreadId: BOT_THREAD_ID,
          environmentId: ENV_ID,
        }),
      ).toBeNull();
    }
    expect(
      messageMentionsBot({
        text: "问一下 @七喜foo 看看",
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toBe(false);
    expect(
      messageMentionsBot({
        text: "请@七喜帮我检查一下 CI 失败原因",
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toBe(true);

    const otherThreadHref = formatComposerContextHref(
      "thread",
      toKindScopedComposerContextId("thread", `${BOT_THREAD_ID}-other`),
    );
    expect(
      parseLeadingBotMention({
        text: `[Other](${otherThreadHref}) check this`,
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toBeNull();
    expect(
      messageMentionsBot({
        text: `See [Other](${otherThreadHref})`,
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toBe(false);

    expect(
      parseLeadingBotMention({
        text: "`@bot` run this",
        botName: "Bot",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toBeNull();

    expect(
      messageMentionsBot({
        text: "Reach out to dev@bot.example or run `@bot` in bash",
        botName: "七喜",
        botThreadId: BOT_THREAD_ID,
        environmentId: ENV_ID,
      }),
    ).toBe(false);
  });

  it("round-trips the receipt turn item id and rejects other items", () => {
    expect(botMentionReceiptTurnItemId("msg:direct")).toBe("turn-item:bot-mention:msg:direct");
    expect(parseBotMentionReceiptMessageId("turn-item:bot-mention:msg:direct")).toBe("msg:direct");

    expect(parseBotMentionReceiptMessageId("turn-item:bot-mention:")).toBeNull();
    expect(parseBotMentionReceiptMessageId("turn-item:user-message:msg:direct")).toBeNull();
    expect(parseBotMentionReceiptMessageId("bot-mention:msg:direct")).toBeNull();
    expect(parseBotMentionReceiptMessageId("")).toBeNull();
  });
});
