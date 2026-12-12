import {
  EnvironmentAuthorizationError,
  SlackError,
  SlackSendUnconfirmed,
  SlackTs,
  SlackUserId,
  type SlackMessage,
  type SlackPerson,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  SLACK_SENT_VISIBLE_MS,
  reconcileSlackOutbox,
  slackOutboxDiscard,
  slackOutboxFail,
  slackOutboxNextExpiry,
  slackOutboxRetry,
  slackOutboxSend,
  slackOutboxSucceed,
  slackOutboxUnconfirmed,
  slackOutboxView,
  slackSendOutcome,
  type SlackOutboxItem,
} from "./slackOutbox.logic";

const viewerId = SlackUserId.make("U0000000002");
const otherId = SlackUserId.make("U0000000001");
const viewer: SlackPerson = { id: viewerId, name: "Lee Chen", isBot: false };
const other: SlackPerson = { id: otherId, name: "Ada Park", isBot: false };

// 2023-11-14T22:13:20.000Z
const T0 = 1_700_000_000_000;

const message = (ts: string, text: string, author: SlackPerson | null = viewer): SlackMessage => ({
  ts: SlackTs.make(ts),
  author,
  text,
  files: [],
});

const item = (overrides: Partial<SlackOutboxItem> = {}): SlackOutboxItem => ({
  id: "a",
  text: "Ship it",
  sentAt: T0,
  state: "sending",
  reason: null,
  ...overrides,
});

describe("slackOutboxSend", () => {
  it("appends a sending item with the trimmed text and the send time", () => {
    expect(slackOutboxSend([], { id: "a", text: "  Ship it \n", now: T0 })).toEqual([
      { id: "a", text: "Ship it", sentAt: T0, state: "sending", reason: null },
    ]);
  });

  it("keeps two sends in the same millisecond in the order they were made", () => {
    const first = slackOutboxSend([], { id: "a", text: "One", now: T0 });
    const both = slackOutboxSend(first, { id: "b", text: "Two", now: T0 });
    expect(both.map((entry) => [entry.id, entry.sentAt])).toEqual([
      ["a", T0],
      ["b", T0 + 1],
    ]);
  });

  it("adds nothing for blank text", () => {
    expect(slackOutboxSend([], { id: "a", text: " \n\t", now: T0 })).toEqual([]);
  });
});

describe("transitions", () => {
  const sent = message("1700000001.000100", "Ship it");

  it("marks a sending item sent with the server's message and the time it answered", () => {
    expect(slackOutboxSucceed([item()], "a", sent, T0 + 900)).toEqual([
      item({ state: "sent", message: sent, confirmedAt: T0 + 900 }),
    ]);
  });

  it("marks a sending item failed with its reason", () => {
    const reason = { reason: "rate-limited", retryAfterSeconds: 12 } as const;
    expect(slackOutboxFail([item()], "a", reason)).toEqual([item({ state: "failed", reason })]);
  });

  it("marks a sending item unconfirmed with no reason", () => {
    expect(slackOutboxUnconfirmed([item()], "a")).toEqual([item({ state: "unconfirmed" })]);
  });

  it.each([
    ["succeed", (items: ReadonlyArray<SlackOutboxItem>) => slackOutboxSucceed(items, "b", sent, 1)],
    [
      "fail",
      (items: ReadonlyArray<SlackOutboxItem>) =>
        slackOutboxFail(items, "b", { reason: "failed", retryAfterSeconds: undefined }),
    ],
    ["unconfirmed", (items: ReadonlyArray<SlackOutboxItem>) => slackOutboxUnconfirmed(items, "b")],
    ["retry", (items: ReadonlyArray<SlackOutboxItem>) => slackOutboxRetry(items, "b")],
    ["discard", (items: ReadonlyArray<SlackOutboxItem>) => slackOutboxDiscard(items, "b")],
  ])("leaves the items alone when %s names an unknown item", (_name, transition) => {
    const items = [item({ state: "failed", reason: { reason: "failed", retryAfterSeconds: 1 } })];
    expect(transition(items)).toEqual(items);
  });

  it("does not settle an item that was already discarded or answered", () => {
    const failed = item({ state: "failed", reason: { reason: "failed", retryAfterSeconds: 1 } });
    expect(slackOutboxSucceed([failed], "a", sent, 1)).toEqual([failed]);
    expect(slackOutboxUnconfirmed([failed], "a")).toEqual([failed]);
  });

  it.each(["failed", "unconfirmed"] as const)(
    "retries a %s item as sending again in its place, clearing the reason",
    (state) => {
      const items = [
        item({
          state,
          reason: state === "failed" ? { reason: "failed", retryAfterSeconds: 1 } : null,
        }),
        item({ id: "b", sentAt: T0 + 5 }),
      ];
      expect(slackOutboxRetry(items, "a")).toEqual([item(), item({ id: "b", sentAt: T0 + 5 })]);
    },
  );

  it.each(["sending", "sent"] as const)("does not retry a %s item", (state) => {
    const items = [item({ state, ...(state === "sent" ? { message: sent, confirmedAt: 1 } : {}) })];
    expect(slackOutboxRetry(items, "a")).toBe(items);
  });

  it.each(["failed", "unconfirmed"] as const)("discards a %s item", (state) => {
    const keep = item({ id: "b" });
    expect(slackOutboxDiscard([item({ state }), keep], "a")).toEqual([keep]);
  });

  it("does not discard a message that is still sending", () => {
    const items = [item()];
    expect(slackOutboxDiscard(items, "a")).toBe(items);
  });
});

describe("slackSendOutcome", () => {
  it("treats Slack's unconfirmed answer as unconfirmed", () => {
    expect(slackSendOutcome(new SlackSendUnconfirmed({ message: "not found" }))).toEqual({
      state: "unconfirmed",
    });
  });

  it("treats a Slack error as not sent, with its reason and wait", () => {
    expect(
      slackSendOutcome(
        new SlackError({ reason: "rate-limited", message: "busy", retryAfterSeconds: 12 }),
      ),
    ).toEqual({ state: "failed", reason: { reason: "rate-limited", retryAfterSeconds: 12 } });
    expect(slackSendOutcome(new SlackError({ reason: "missing-scope", message: "no" }))).toEqual({
      state: "failed",
      reason: { reason: "missing-scope", retryAfterSeconds: undefined },
    });
  });

  it("treats a refused grant as not sent", () => {
    expect(
      slackSendOutcome(
        new EnvironmentAuthorizationError({
          message: "read only",
          requiredScope: "orchestration:operate",
        }),
      ),
    ).toEqual({ state: "failed", reason: { reason: "forbidden", retryAfterSeconds: undefined } });
  });

  it.each([new Error("socket closed"), "lost", undefined])(
    "treats any other failure as unconfirmed, because the post may have reached Slack (%s)",
    (failure) => {
      expect(slackSendOutcome(failure)).toEqual({ state: "unconfirmed" });
    },
  );
});

describe("reconcileSlackOutbox", () => {
  const unconfirmed = item({ state: "unconfirmed" });

  it("clears an unconfirmed item once the viewer's message with the same trimmed text appears", () => {
    expect(
      reconcileSlackOutbox(
        [unconfirmed],
        [message("1700000002.000000", "  Ship it\n")],
        viewerId,
        T0,
      ),
    ).toEqual([]);
  });

  it("matches text that Slack escaped", () => {
    const escaped = item({ state: "unconfirmed", text: "a < b && c > d" });
    expect(
      reconcileSlackOutbox(
        [escaped],
        [message("1700000002.000000", "a &lt; b &amp;&amp; c &gt; d")],
        viewerId,
        T0,
      ),
    ).toEqual([]);
  });

  it("matches a URL that Slack stored wrapped in angle brackets", () => {
    const link = item({ state: "unconfirmed", text: "see https://example.com/pr/12?a=1&b=2" });
    expect(
      reconcileSlackOutbox(
        [link],
        [message("1700000002.000000", "see <https://example.com/pr/12?a=1&amp;b=2>")],
        viewerId,
        T0,
      ),
    ).toEqual([]);
  });

  it("matches a URL that Slack stored with a label, and text with other whitespace", () => {
    const link = item({ state: "unconfirmed", text: "see https://example.com\nplease" });
    expect(
      reconcileSlackOutbox(
        [link],
        [message("1700000002.000000", "see <https://example.com|https://example.com> please")],
        viewerId,
        T0,
      ),
    ).toEqual([]);
  });

  it("does not unwrap a mention", () => {
    const mention = item({ state: "unconfirmed", text: "hi <@U0000000001>" });
    const items = [mention];
    expect(
      reconcileSlackOutbox(items, [message("1700000002.000000", "hi U0000000001")], viewerId, T0),
    ).toBe(items);
    expect(
      reconcileSlackOutbox(
        items,
        [message("1700000002.000000", "hi <@U0000000001>")],
        viewerId,
        T0,
      ),
    ).toEqual([]);
  });

  it("clears an item whose match is exactly the clock skew before it was sent", () => {
    expect(
      reconcileSlackOutbox([unconfirmed], [message("1699999995.000000", "Ship it")], viewerId, T0),
    ).toEqual([]);
  });

  it("keeps an item when the viewer's identical message was already in the conversation", () => {
    const earlier = { ...unconfirmed, afterTs: SlackTs.make("1700000001.000000") };
    const items = [earlier];
    expect(
      reconcileSlackOutbox(items, [message("1700000001.000000", "Ship it")], viewerId, T0),
    ).toBe(items);
    expect(
      reconcileSlackOutbox(items, [message("1700000001.000001", "Ship it")], viewerId, T0),
    ).toEqual([]);
  });

  it.each([
    ["just before the clock skew allows", message("1699999994.999000", "Ship it")],
    ["20 seconds before it was sent", message("1699999980.000000", "Ship it")],
    ["from someone else", message("1700000002.000000", "Ship it", other)],
    ["from an unknown author", message("1700000002.000000", "Ship it", null)],
    ["with other text", message("1700000002.000000", "Ship it now")],
  ])("keeps an unconfirmed item for a message %s", (_name, candidate) => {
    const items = [unconfirmed];
    expect(reconcileSlackOutbox(items, [candidate], viewerId, T0)).toBe(items);
  });

  it("keeps every item while the viewer is unknown", () => {
    const items = [unconfirmed];
    expect(
      reconcileSlackOutbox(items, [message("1700000002.000000", "Ship it")], undefined, T0),
    ).toBe(items);
  });

  it.each(["sending", "failed"] as const)(
    "keeps a %s item even when a matching message appears",
    (state) => {
      const items = [item({ state })];
      expect(
        reconcileSlackOutbox(items, [message("1700000002.000000", "Ship it")], viewerId, T0),
      ).toBe(items);
    },
  );

  it("clears only one of two identical unconfirmed items for one message", () => {
    const second = item({ id: "b", state: "unconfirmed", sentAt: T0 + 10 });
    expect(
      reconcileSlackOutbox(
        [unconfirmed, second],
        [message("1700000002.000000", "Ship it")],
        viewerId,
        T0,
      ),
    ).toEqual([second]);
  });

  it("does not clear an unconfirmed item with a message another sent item already accounts for", () => {
    const delivered = message("1700000002.000000", "Ship it");
    const sent = item({ id: "s", state: "sent", message: delivered, confirmedAt: T0 });
    const items = [sent, item({ id: "u", state: "unconfirmed", sentAt: T0 + 1 })];
    expect(reconcileSlackOutbox(items, [delivered], viewerId, T0 + 1)).toEqual(items);
  });

  describe("a sent item", () => {
    const delivered = message("1700000001.000100", "Ship it");
    const sent = item({ state: "sent", message: delivered, confirmedAt: T0 });

    it("stays while Sent is shown, even once the conversation has the message", () => {
      const items = [sent];
      expect(
        reconcileSlackOutbox(items, [delivered], viewerId, T0 + SLACK_SENT_VISIBLE_MS - 1),
      ).toBe(items);
    });

    it("is cleared once Sent has shown and the conversation has the message", () => {
      expect(
        reconcileSlackOutbox([sent], [delivered], viewerId, T0 + SLACK_SENT_VISIBLE_MS),
      ).toEqual([]);
    });

    it("stays until the conversation has the message, so it never disappears", () => {
      const items = [sent];
      expect(reconcileSlackOutbox(items, [], viewerId, T0 + SLACK_SENT_VISIBLE_MS * 10)).toBe(
        items,
      );
    });
  });
});

describe("slackOutboxNextExpiry", () => {
  it("is when the earliest Sent stops showing", () => {
    const delivered = message("1700000001.000100", "Ship it");
    expect(
      slackOutboxNextExpiry([
        item({ id: "a", state: "sent", message: delivered, confirmedAt: T0 + 500 }),
        item({ id: "b", state: "sent", message: delivered, confirmedAt: T0 + 200 }),
        item({ id: "c" }),
      ]),
    ).toBe(T0 + 200 + SLACK_SENT_VISIBLE_MS);
  });

  it("is undefined with nothing sent", () => {
    expect(slackOutboxNextExpiry([item(), item({ id: "b", state: "unconfirmed" })])).toBe(
      undefined,
    );
  });
});

describe("slackOutboxView", () => {
  const first = message("1699999900.000100", "Hello", other);

  it("places pending messages by time, as the viewer, in the order they were sent", () => {
    const view = slackOutboxView(
      [
        item({ id: "a", text: "One", sentAt: T0 + 123 }),
        item({
          id: "b",
          text: "Two",
          sentAt: T0 + 124,
          state: "failed",
          reason: { reason: "failed", retryAfterSeconds: undefined },
        }),
        item({ id: "c", text: "Three", sentAt: T0 + 125, state: "unconfirmed" }),
      ],
      [first],
      viewer,
    );
    expect(view.messages).toEqual([
      first,
      { ts: "1700000000.123000", author: viewer, text: "One", files: [] },
      { ts: "1700000000.124000", author: viewer, text: "Two", files: [] },
      { ts: "1700000000.125000", author: viewer, text: "Three", files: [] },
    ]);
    expect([...view.delivery]).toEqual([
      ["1700000000.123000", "sending"],
      ["1700000000.124000", "failed"],
      ["1700000000.125000", "unconfirmed"],
    ]);
  });

  it("shows a sent message at its real time until the conversation has it, then only once", () => {
    const delivered = message("1700000200.000100", "Ship it");
    const sent = item({ state: "sent", message: delivered, confirmedAt: T0 });
    const before = slackOutboxView([sent], [first], viewer);
    expect(before.messages).toEqual([first, delivered]);
    expect([...before.delivery]).toEqual([["1700000200.000100", "sent"]]);

    const after = slackOutboxView([sent], [first, delivered], viewer);
    expect(after.messages).toEqual([first, delivered]);
    expect([...after.delivery]).toEqual([["1700000200.000100", "sent"]]);
  });

  it("keeps a failed message before the newer messages that arrived after it", () => {
    const older = message("1700000000.000100", "Earlier", other);
    const newer = message("1700000100.000100", "Later", other);
    const failed = item({
      sentAt: T0 + 50_000,
      state: "failed",
      reason: { reason: "failed", retryAfterSeconds: undefined },
    });
    const view = slackOutboxView([failed], [older, newer], viewer);
    expect(view.messages.map((entry) => entry.text)).toEqual(["Earlier", "Ship it", "Later"]);
  });

  it("is the conversation alone with an empty outbox", () => {
    const view = slackOutboxView([], [first], viewer);
    expect(view.messages).toEqual([first]);
    expect(view.delivery.size).toBe(0);
  });
});
