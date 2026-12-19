import type { PullRequestComment, PullRequestConversationThread } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { conversationItems, filterConversationItems } from "./conversationItems.ts";

const comment = (
  id: string,
  at: number,
  options: { readonly bot?: boolean; readonly reviewState?: string } = {},
): PullRequestComment => ({
  id,
  kind: "issue-comment",
  author: {
    login: options.bot === true ? "ci" : "theo",
    name: null,
    avatarUrl: null,
    isBot: options.bot === true,
  },
  body: id,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, at)).toISOString(),
  url: null,
  path: null,
  reviewState: options.reviewState ?? null,
  reactions: [],
});

it("conversations sit among comments by time, and the bot filter keeps what apps/web keeps", () => {
  const finding = comment("finding", 2, { bot: true });
  const reply = comment("reply", 4);
  const thread: PullRequestConversationThread = {
    id: "thread",
    path: "src/a.ts",
    line: 3,
    side: "right",
    isResolved: false,
    isOutdated: false,
    comments: [finding, reply],
  };
  const items = conversationItems(
    [comment("first", 1), finding, comment("chatter", 3, { bot: true }), reply, comment("last", 5)],
    [thread],
  );
  assert.deepStrictEqual(
    items.map((item) => item.id),
    ["first", "thread", "chatter", "last"],
  );
  const verdict = comment("approval", 6, { bot: true, reviewState: "APPROVED" });
  const shown = filterConversationItems([...items, ...conversationItems([verdict], [])], {
    bots: false,
    resolved: false,
  });
  // A bot's finding stays beside a human reply, and its approval is a verdict, not chatter.
  assert.deepStrictEqual(
    shown.map((item) => item.id),
    ["first", "thread", "last", "approval"],
  );
});
