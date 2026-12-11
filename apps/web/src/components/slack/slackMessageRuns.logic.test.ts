import {
  SlackChannelId,
  SlackTs,
  SlackUserId,
  type SlackMessage,
  type SlackPerson,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  slackDayStartMs,
  slackMessageUrl,
  slackReaderItems,
  type SlackReaderItem,
} from "./slackMessageRuns.logic";

const ada: SlackPerson = { id: SlackUserId.make("U0000000001"), name: "Ada Park", isBot: false };
const ben: SlackPerson = { id: SlackUserId.make("U0000000002"), name: "Ben Ito", isBot: false };
const channelId = SlackChannelId.make("C0000000001");

const tsAt = (iso: string) => SlackTs.make(`${Date.parse(iso) / 1000}.000100`);

const message = (
  iso: string,
  author: SlackPerson | null = ada,
  extra: Partial<SlackMessage> = {},
): SlackMessage => ({ ts: tsAt(iso), author, text: iso, files: [], ...extra });

const shape = (items: ReadonlyArray<SlackReaderItem>) =>
  items.map((item) => (item.kind === "run" ? item.messages.map((entry) => entry.text) : item.kind));

const items = (messages: ReadonlyArray<SlackMessage>, firstUnreadTs?: string, timeZone = "UTC") =>
  slackReaderItems({ messages, firstUnreadTs, timeZone });

describe("slackReaderItems", () => {
  it("returns nothing for no messages", () => {
    expect(items([])).toEqual([]);
  });

  it("groups one person's messages less than five minutes apart under one run", () => {
    const result = items([
      message("2026-12-10T12:00:00Z"),
      message("2026-12-10T12:01:00Z"),
      message("2026-12-10T12:05:59Z"),
    ]);
    expect(shape(result)).toEqual([
      "day",
      ["2026-12-10T12:00:00Z", "2026-12-10T12:01:00Z", "2026-12-10T12:05:59Z"],
    ]);
    expect(result[1]).toMatchObject({ kind: "run", author: ada });
  });

  it("starts a new run when the gap is exactly five minutes", () => {
    expect(
      shape(items([message("2026-12-10T12:00:00Z"), message("2026-12-10T12:05:00Z")])),
    ).toEqual(["day", ["2026-12-10T12:00:00Z"], ["2026-12-10T12:05:00Z"]]);
  });

  it("starts a new run for another person and gives each run its own author", () => {
    const result = items([
      message("2026-12-10T12:00:00Z", ada),
      message("2026-12-10T12:01:00Z", ben),
      message("2026-12-10T12:02:00Z", ada),
    ]);
    expect(shape(result)).toEqual([
      "day",
      ["2026-12-10T12:00:00Z"],
      ["2026-12-10T12:01:00Z"],
      ["2026-12-10T12:02:00Z"],
    ]);
    expect(result.flatMap((item) => (item.kind === "run" ? [item.author] : []))).toEqual([
      ada,
      ben,
      ada,
    ]);
    expect(new Set(result.map((item) => item.key)).size).toBe(result.length);
  });

  it("never groups messages with no known author", () => {
    expect(
      shape(items([message("2026-12-10T12:00:00Z", null), message("2026-12-10T12:01:00Z", null)])),
    ).toEqual(["day", ["2026-12-10T12:00:00Z"], ["2026-12-10T12:01:00Z"]]);
  });

  it("groups people without ids by name, and never an id-less person with one who has an id", () => {
    const bot: SlackPerson = { name: "Deploy bot", isBot: true };
    expect(
      shape(
        items([
          message("2026-12-10T12:00:00Z", bot),
          message("2026-12-10T12:01:00Z", bot),
          message("2026-12-10T12:02:00Z", { ...ada, id: undefined }),
          message("2026-12-10T12:03:00Z", ada),
        ]),
      ),
    ).toEqual([
      "day",
      ["2026-12-10T12:00:00Z", "2026-12-10T12:01:00Z"],
      ["2026-12-10T12:02:00Z"],
      ["2026-12-10T12:03:00Z"],
    ]);
  });

  it("starts a run at a thread parent and again after it", () => {
    expect(
      shape(
        items([
          message("2026-12-10T12:00:00Z"),
          message("2026-12-10T12:01:00Z", ada, { replyCount: 2 }),
          message("2026-12-10T12:02:00Z"),
        ]),
      ),
    ).toEqual([
      "day",
      ["2026-12-10T12:00:00Z"],
      ["2026-12-10T12:01:00Z"],
      ["2026-12-10T12:02:00Z"],
    ]);
  });

  it("keeps a message with no replies in its run", () => {
    expect(
      shape(
        items([
          message("2026-12-10T12:00:00Z"),
          message("2026-12-10T12:01:00Z", ada, { replyCount: 0 }),
        ]),
      ),
    ).toEqual(["day", ["2026-12-10T12:00:00Z", "2026-12-10T12:01:00Z"]]);
  });

  it("puts a New divider before the first unread message, which starts its own run", () => {
    const messages = [
      message("2026-12-10T12:00:00Z"),
      message("2026-12-10T12:01:00Z"),
      message("2026-12-10T12:02:00Z"),
    ];
    expect(shape(items(messages, tsAt("2026-12-10T12:01:00Z")))).toEqual([
      "day",
      ["2026-12-10T12:00:00Z"],
      "new",
      ["2026-12-10T12:01:00Z", "2026-12-10T12:02:00Z"],
    ]);
  });

  it.each([
    ["no unread marker", undefined],
    ["a marker for a message not loaded", tsAt("2026-12-09T08:00:00Z")],
  ])("shows no New divider for %s", (_name, firstUnreadTs) => {
    expect(
      shape(
        items([message("2026-12-10T12:00:00Z"), message("2026-12-10T12:01:00Z")], firstUnreadTs),
      ),
    ).toEqual(["day", ["2026-12-10T12:00:00Z", "2026-12-10T12:01:00Z"]]);
  });

  it("puts the day divider before the New divider when both fall on one message", () => {
    expect(
      shape(
        items(
          [message("2026-12-09T12:00:00Z"), message("2026-12-10T12:00:00Z")],
          tsAt("2026-12-10T12:00:00Z"),
        ),
      ),
    ).toEqual(["day", ["2026-12-09T12:00:00Z"], "day", "new", ["2026-12-10T12:00:00Z"]]);
  });

  it("splits runs at local midnight in the given time zone", () => {
    const messages = [message("2026-12-10T23:58:00Z"), message("2026-12-11T00:01:00Z")];
    const utc = items(messages, undefined, "UTC");
    expect(shape(utc)).toEqual(["day", ["2026-12-10T23:58:00Z"], "day", ["2026-12-11T00:01:00Z"]]);
    expect(utc.flatMap((item) => (item.kind === "day" ? [item.dayStartMs] : []))).toEqual([
      Date.parse("2026-12-10T00:00:00Z"),
      Date.parse("2026-12-11T00:00:00Z"),
    ]);

    const chicago = items(messages, undefined, "America/Chicago");
    expect(shape(chicago)).toEqual(["day", ["2026-12-10T23:58:00Z", "2026-12-11T00:01:00Z"]]);
    expect(chicago[0]).toEqual({
      kind: "day",
      key: expect.any(String),
      dayStartMs: Date.parse("2026-12-10T06:00:00Z"),
    });
  });
});

describe("slackDayStartMs", () => {
  it.each([
    ["UTC", "2026-12-11T00:00:00Z", "2026-12-11T00:00:00Z"],
    ["UTC", "2026-12-11T23:59:59Z", "2026-12-11T00:00:00Z"],
    ["America/Chicago", "2026-12-11T05:59:59Z", "2026-12-10T06:00:00Z"],
    ["America/Chicago", "2026-12-11T06:00:00Z", "2026-12-11T06:00:00Z"],
    ["Asia/Tokyo", "2026-12-10T15:00:00Z", "2026-12-10T15:00:00Z"],
    ["Asia/Kolkata", "2026-12-10T18:29:00Z", "2026-12-09T18:30:00Z"],
    ["America/Chicago", "2026-03-08T17:00:00Z", "2026-03-08T06:00:00Z"],
    ["America/Chicago", "2026-11-01T18:00:00Z", "2026-11-01T05:00:00Z"],
    ["Australia/Sydney", "2026-04-05T02:00:00Z", "2026-04-04T13:00:00Z"],
  ])("in %s, %s falls on the day that began at %s", (timeZone, at, start) => {
    expect(slackDayStartMs(Date.parse(at), timeZone)).toBe(Date.parse(start));
  });
});

describe("slackMessageUrl", () => {
  it("links a top-level message by its timestamp without the dot", () => {
    expect(slackMessageUrl(channelId, message("2023-11-14T22:13:21Z"))).toBe(
      "https://slack.com/archives/C0000000001/p1700000001000100",
    );
  });

  it("links a thread parent like a top-level message", () => {
    const parent = message("2023-11-14T22:13:21Z");
    expect(slackMessageUrl(channelId, { ...parent, threadTs: parent.ts, replyCount: 2 })).toBe(
      "https://slack.com/archives/C0000000001/p1700000001000100",
    );
  });

  it("links a reply inside its thread", () => {
    const reply = message("2023-11-14T22:13:25Z", ada, {
      threadTs: SlackTs.make("1700000001.000100"),
    });
    expect(slackMessageUrl(channelId, reply)).toBe(
      "https://slack.com/archives/C0000000001/p1700000005000100?thread_ts=1700000001.000100&cid=C0000000001",
    );
  });
});
