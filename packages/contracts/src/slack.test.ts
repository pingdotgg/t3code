import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  applySlackStreamEvent,
  compareSlackTs,
  isSlackUnread,
  maxSlackTs,
  SlackChannelId,
  type SlackConnectionStatus,
  type SlackRow,
  type SlackStreamEvent,
  SlackTeamId,
  SlackTs,
  slackConversationKey,
  slackMessageKey,
  slackPreviewText,
  slackUnlabelledMentionIds,
  slackUnseenCount,
  slackWebUrl,
} from "./slack.ts";

const decodeTs = Schema.decodeSync(SlackTs);

describe("Slack timestamp helpers", () => {
  it("compares seconds before microseconds, even across digit widths", () => {
    expect(compareSlackTs(decodeTs("9.000001"), decodeTs("10.000000"))).toBeLessThan(0);
    expect(compareSlackTs(decodeTs("10.000000"), decodeTs("9.999999"))).toBeGreaterThan(0);
  });

  it("compares microseconds exactly at the largest seconds value", () => {
    expect(
      compareSlackTs(decodeTs("999999999999.999998"), decodeTs("999999999999.999999")),
    ).toBeLessThan(0);
    expect(compareSlackTs(decodeTs("0.000001"), decodeTs("0.000000"))).toBeGreaterThan(0);
    expect(compareSlackTs(decodeTs("10.000001"), decodeTs("000000000010.000001"))).toBe(0);
  });

  it("finds the numeric maximum in any order and skips absent timestamps", () => {
    expect(maxSlackTs()).toBeUndefined();
    expect(maxSlackTs(undefined, undefined)).toBeUndefined();
    expect(maxSlackTs(undefined, decodeTs("0.000000"))).toBe("0.000000");
    expect(
      maxSlackTs(decodeTs("9.999999"), decodeTs("10.000001"), undefined, decodeTs("10.000000")),
    ).toBe("10.000001");
  });
});

describe("isSlackUnread", () => {
  it.each([
    ["latest newer than both markers", "10.000001", "9.999999", "10.000000", true],
    ["latest equal to last_read", "10.000000", "10.000000", "9.999999", false],
    ["latest older than last_read", "9.999999", "10.000001", "9.999998", false],
    ["latest equal to seen", "10.000000", "9.999999", "10.000000", false],
    ["latest older than seen", "10.000000", "9.999999", "10.000001", false],
    ["only last_read, newer latest", "10.000001", "10.000000", undefined, true],
    ["only last_read, equal latest", "10.000000", "10.000000", undefined, false],
    ["only seen, newer latest", "10.000001", undefined, "10.000000", true],
    ["only seen, equal latest", "10.000000", undefined, "10.000000", false],
    ["latest at zero and neither marker", "0.000000", undefined, undefined, true],
    ["no latest, both markers", undefined, "9.999999", "10.000000", false],
    ["no latest, neither marker", undefined, undefined, undefined, false],
  ] as const)("reports unread correctly for %s", (_case, latest, lastRead, seen, expected) => {
    expect(
      isSlackUnread({
        latestTs: latest === undefined ? undefined : decodeTs(latest),
        slackLastReadTs: lastRead === undefined ? undefined : decodeTs(lastRead),
        seenTs: seen === undefined ? undefined : decodeTs(seen),
      }),
    ).toBe(expected);
  });
});

const channelId = SlackChannelId.make("C0000000001");
const threadTs = decodeTs("9.000001");

describe("Slack keys and URLs", () => {
  it("includes a thread in the conversation key only when one is supplied", () => {
    expect(slackConversationKey({ channelId })).toBe("C0000000001");
    expect(slackConversationKey({ channelId, threadTs })).toBe("C0000000001/9.000001");
  });

  it("keys a message by its channel and exact timestamp", () => {
    expect(slackMessageKey(channelId, threadTs)).toBe("C0000000001@9.000001");
  });

  it("builds workspace URLs for channels and threads", () => {
    const teamId = SlackTeamId.make("T0000000001");
    expect(slackWebUrl({ teamId, channelId })).toBe(
      "https://app.slack.com/client/T0000000001/C0000000001",
    );
    expect(slackWebUrl({ teamId, channelId, threadTs })).toBe(
      "https://app.slack.com/client/T0000000001/C0000000001/thread/C0000000001-9.000001",
    );
  });
});

describe("slackPreviewText", () => {
  it("renders mention labels, channel labels, link labels, and bare links on one line", () => {
    expect(
      slackPreviewText(
        "  <@U0000000002|Ada Park>\n\t<#C0000000001|deploys>  " +
          "<https://example.slack.com/docs|Docs &amp; notes> " +
          "<https://example.slack.com> &lt;ready&gt;  ",
      ),
    ).toBe("@Ada Park #deploys Docs & notes https://example.slack.com <ready>");
  });

  it.each([
    ["an unlabelled mention", "<@U0000000002>", "@U0000000002"],
    ["an unlabelled channel link", "<#C0000000001>", "#C0000000001"],
    ["an empty-label mention", "<@U0000000002|>", "@U0000000002"],
    ["an empty-label channel link", "<#C0000000001|>", "#C0000000001"],
    ["an empty-label link", "<https://example.slack.com|>", "https://example.slack.com"],
  ])("falls back to the identifier or url for %s", (_name, markup, expected) => {
    expect(slackPreviewText(`ping ${markup} now`)).toBe(`ping ${expected} now`);
  });

  it("names unlabelled mentions from the supplied names and truncates after substituting", () => {
    const names = new Map([["U0000000002", "Ada Park"]]);
    expect(slackPreviewText("<@U0000000002|Ben> <@U0000000002> <@U0000000003>", names)).toBe(
      "@Ben @Ada Park @U0000000003",
    );
    expect(slackPreviewText(`<@U0000000002>${"a".repeat(152)}`, names)).toBe(
      `@Ada Park${"a".repeat(150)}…`,
    );
  });

  it("lists each unlabelled mention once, in order", () => {
    expect(
      slackUnlabelledMentionIds("<@U0000000002> <@U0000000003|Ben> <@U0000000004|> <@U0000000002>"),
    ).toEqual(["U0000000002", "U0000000004"]);
  });

  it("preserves escaped literal markup and decodes entities once", () => {
    expect(slackPreviewText("&lt;literal|text&gt; &amp;lt;")).toBe("<literal|text> &lt;");
  });

  it("keeps empty text and text at the size limit, and includes the ellipsis in the limit", () => {
    expect(slackPreviewText(" \n\t ")).toBe("");
    expect(slackPreviewText("a".repeat(160))).toBe("a".repeat(160));
    expect(slackPreviewText("a".repeat(161))).toBe(`${"a".repeat(159)}…`);
  });

  it("does not split a supplementary character when truncating", () => {
    expect(slackPreviewText("🚀".repeat(160))).toBe("🚀".repeat(160));
    expect(slackPreviewText("🚀".repeat(161))).toBe(`${"🚀".repeat(159)}…`);
  });
});

const status: SlackConnectionStatus = { _tag: "reconnecting" };
const disconnected = {
  _tag: "not-connected",
  reason: "missing-tool",
  command: "mcp-gateway",
} satisfies SlackConnectionStatus;

const olderRow = {
  key: "C0000000001@9.000001",
  ref: { channelId },
  conversation: { id: channelId, kind: "channel", name: "deploys" },
  author: null,
  ts: threadTs,
  preview: "First message",
  unread: false,
  unreadCount: null,
  readable: true,
  permalink: "https://example.slack.com/archives/C0000000001/p9000001",
} satisfies SlackRow;

const newerRow = {
  ...olderRow,
  key: "C0000000001@10.000000",
  ts: decodeTs("10.000000"),
  preview: "Second message",
  unread: true,
} satisfies SlackRow;

const snapshot = {
  _tag: "snapshot",
  status,
  activity: [newerRow, olderRow],
} satisfies SlackStreamEvent;

describe("applySlackStreamEvent", () => {
  it.each([
    { _tag: "status", status },
    { _tag: "activity-upsert", row: olderRow },
    { _tag: "activity-remove", key: olderRow.key },
    { _tag: "lists-invalidated", tabs: ["dms"] },
  ] satisfies SlackStreamEvent[])("ignores $_tag before the snapshot", (event) => {
    expect(applySlackStreamEvent(undefined, event)).toBeUndefined();
  });

  it("initializes a snapshot with zero versions for all tabs", () => {
    expect(applySlackStreamEvent(undefined, snapshot)).toEqual({
      status,
      rows: [newerRow, olderRow],
      listsVersion: { dms: 0, threads: 0, channels: 0 },
    });
  });

  it("replaces a matching key, reorders the row, and avoids duplicates when replayed", () => {
    const initial = applySlackStreamEvent(undefined, snapshot);
    const updatedRow = { ...olderRow, ts: decodeTs("10.000001"), preview: "Updated message" };
    const upsert = { _tag: "activity-upsert", row: updatedRow } satisfies SlackStreamEvent;
    const updated = applySlackStreamEvent(initial, upsert);
    expect(updated?.rows).toEqual([updatedRow, newerRow]);
    expect(applySlackStreamEvent(updated, upsert)?.rows).toEqual([updatedRow, newerRow]);
    expect(initial?.rows).toEqual([newerRow, olderRow]);
  });

  it("inserts an older event after a newer one already in the list", () => {
    const initial = applySlackStreamEvent(undefined, { ...snapshot, activity: [newerRow] });
    expect(
      applySlackStreamEvent(initial, { _tag: "activity-upsert", row: olderRow })?.rows,
    ).toEqual([newerRow, olderRow]);
  });

  it("updates status while keeping rows and tab versions", () => {
    const initial = applySlackStreamEvent(undefined, snapshot);
    expect(applySlackStreamEvent(initial, { _tag: "status", status: disconnected })).toEqual({
      status: disconnected,
      rows: [newerRow, olderRow],
      listsVersion: { dms: 0, threads: 0, channels: 0 },
    });
  });

  it("removes only the matching row, including when the removal is replayed", () => {
    const initial = applySlackStreamEvent(undefined, snapshot);
    const remove = { _tag: "activity-remove", key: newerRow.key } satisfies SlackStreamEvent;
    const remaining = applySlackStreamEvent(initial, remove);
    expect(remaining?.rows).toEqual([olderRow]);
    expect(applySlackStreamEvent(remaining, remove)?.rows).toEqual([olderRow]);
  });

  it("increments only named tabs for each invalidation and keeps versions across snapshots", () => {
    const initial = applySlackStreamEvent(undefined, snapshot);
    const invalidated = applySlackStreamEvent(initial, {
      _tag: "lists-invalidated",
      tabs: ["dms", "channels", "dms"],
    });
    expect(invalidated?.listsVersion).toEqual({ dms: 2, threads: 0, channels: 1 });
    expect(
      applySlackStreamEvent(invalidated, { ...snapshot, status: disconnected, activity: [] }),
    ).toEqual({
      status: disconnected,
      rows: [],
      listsVersion: { dms: 2, threads: 0, channels: 1 },
    });
  });
});

it("counts only unread activity rows and returns zero before an activity snapshot", () => {
  expect(slackUnseenCount(undefined)).toBe(0);
  expect(slackUnseenCount(applySlackStreamEvent(undefined, { ...snapshot, activity: [] }))).toBe(0);
  expect(slackUnseenCount(applySlackStreamEvent(undefined, snapshot))).toBe(1);
  const latestRow = {
    ...newerRow,
    key: "C0000000001@10.000001",
    ts: decodeTs("10.000001"),
  };
  expect(
    slackUnseenCount(
      applySlackStreamEvent(undefined, { ...snapshot, activity: [latestRow, newerRow, olderRow] }),
    ),
  ).toBe(2);
});
