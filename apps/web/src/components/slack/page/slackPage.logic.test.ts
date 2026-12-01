import {
  EnvironmentId,
  SlackChannelId,
  SlackError,
  SlackTs,
  SlackUserId,
  type SlackRow,
} from "@t3tools/contracts";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { describe, expect, it } from "vite-plus/test";

import { resolveSettingsScope } from "../../settings/settingsScope";
import { validateSettingsRouteSearch } from "../../settings/settingsScopeNavigation";

import {
  SLACK_SEARCH_QUERY_MAX_CHARS,
  groupSlackActivityRows,
  groupSlackSearchRows,
  slackEnvironmentChoice,
  slackHeldFreshKeys,
  slackHoldFreshRows,
  slackKnownUnread,
  slackPageConversation,
  slackPageListTab,
  slackPageSearchFromUrl,
  slackRateLimit,
  slackSearchQuery,
  slackSettingsLink,
  slackUnreadRowCount,
} from "./slackPage.logic";

const channelId = SlackChannelId.make("C0000000001");
const threadTs = SlackTs.make("1700000000.000100");
const permalink = "https://example.slack.com/archives/C0000000001";
const maxQuery = "x".repeat(500);
const emptySearch = { tab: undefined, q: undefined, channel: undefined, thread: undefined };

function row(
  key: string,
  ts: SlackTs,
  unread = false,
  unreadCount: number | null = null,
): SlackRow {
  return {
    key,
    ts,
    unread,
    unreadCount,
    ref: { channelId },
    conversation: { id: channelId, kind: "channel", name: "test" },
    author: { id: SlackUserId.make("U0000000002"), name: null, isBot: false },
    preview: key,
    readable: true,
    permalink,
  };
}

describe("slackPageSearchFromUrl", () => {
  it("supplies every optional key when the URL has no parameters", () => {
    expect(slackPageSearchFromUrl({})).toStrictEqual(emptySearch);
  });

  it.each(["activity", "dms", "threads", "channels"])(
    "keeps the %s tab and valid filters",
    (tab) => {
      expect(
        slackPageSearchFromUrl({
          tab,
          q: "  release notes  ",
          channel: channelId,
          thread: threadTs,
        }),
      ).toStrictEqual({ tab, q: "release notes", channel: channelId, thread: threadTs });
    },
  );

  it.each([["mentions"], ["DMs"], [""], [["dms"]]])(
    "drops unknown tab %j and keeps valid filters",
    (tab) => {
      expect(
        slackPageSearchFromUrl({ tab, q: "release", channel: channelId, thread: threadTs }),
      ).toStrictEqual({ ...emptySearch, q: "release", channel: channelId, thread: threadTs });
    },
  );

  it.each(["U0000000002", "C0", "C00lowercase", "", 123, null])(
    "drops invalid channel %j and its thread",
    (channel) => {
      expect(
        slackPageSearchFromUrl({ tab: "threads", q: "release", channel, thread: threadTs }),
      ).toStrictEqual({ ...emptySearch, tab: "threads", q: "release" });
    },
  );

  it.each(["C00", "D0000000001", "G0000000001"])("keeps valid channel %s by itself", (channel) => {
    expect(slackPageSearchFromUrl({ channel })).toStrictEqual({ ...emptySearch, channel });
  });

  it("drops a valid thread when the channel parameter is missing", () => {
    expect(slackPageSearchFromUrl({ tab: "threads", thread: threadTs })).toStrictEqual({
      ...emptySearch,
      tab: "threads",
    });
  });

  it.each([[""], [" \t\n"], [null], [true], [["release"]], [{ query: "release" }]])(
    "drops blank or malformed query %j",
    (q) => {
      expect(slackPageSearchFromUrl({ q, channel: channelId })).toStrictEqual({
        ...emptySearch,
        channel: channelId,
      });
    },
  );

  it.each([
    [42, "42"],
    [0, "0"],
    [-7, "-7"],
    [` ${maxQuery}x `, maxQuery],
  ])("normalizes query %j to %s", (q, expected) => {
    expect(slackPageSearchFromUrl({ q })).toStrictEqual({ ...emptySearch, q: expected });
  });

  it("keeps a numeric thread whose string form has six fractional digits", () => {
    expect(slackPageSearchFromUrl({ channel: channelId, thread: 1700000000.123456 })).toStrictEqual(
      {
        ...emptySearch,
        channel: channelId,
        thread: "1700000000.123456",
      },
    );
  });

  it.each([
    [""],
    ["1700000000.1234567"],
    [1700000000.0001],
    [0],
    [-1.123456],
    [true],
    [[threadTs]],
  ])("drops malformed thread %j and keeps its channel", (thread) => {
    expect(slackPageSearchFromUrl({ channel: channelId, thread })).toStrictEqual({
      ...emptySearch,
      channel: channelId,
    });
  });
});

describe("slackPageConversation", () => {
  it("returns null without a channel even when a thread is supplied directly", () => {
    expect(slackPageConversation({})).toBeNull();
    expect(slackPageConversation({ thread: threadTs })).toBeNull();
  });

  it("returns the channel reference without a thread field for a channel-only selection", () => {
    expect(slackPageConversation({ tab: "channels", channel: channelId })).toStrictEqual({
      channelId,
    });
  });

  it("returns both IDs for a thread selection", () => {
    expect(slackPageConversation({ channel: channelId, thread: threadTs })).toStrictEqual({
      channelId,
      threadTs,
    });
  });
});

describe("slackSearchQuery", () => {
  it.each(["", " \t\n"])("returns null for blank query %j", (input) => {
    expect(slackSearchQuery(input)).toBeNull();
  });

  it("trims both ends and preserves interior whitespace", () => {
    expect(slackSearchQuery("\t release  notes \n")).toBe("release  notes");
  });

  it("keeps all 500 characters after trimming the input", () => {
    expect(SLACK_SEARCH_QUERY_MAX_CHARS).toBe(500);
    expect(slackSearchQuery(`  ${maxQuery}  `)).toBe(maxQuery);
  });

  it("discards the 501st character", () => {
    expect(slackSearchQuery(`${maxQuery}y`)).toBe(maxQuery);
  });

  it("trims whitespace exposed at the end by truncation", () => {
    const prefix = "x".repeat(499);
    expect(slackSearchQuery(` ${prefix}\ty `)).toBe(prefix);
  });
});

describe("slackPageListTab", () => {
  it.each([
    ["activity", undefined, null],
    ["dms", undefined, "dms"],
    ["threads", undefined, "threads"],
    ["channels", undefined, "channels"],
    ["activity", "release", null],
    ["dms", "release", null],
    ["threads", "release", null],
    ["channels", "release", null],
  ] as const)("selects the list for %s with query %j", (tab, query, expected) => {
    expect(slackPageListTab(tab, query)).toBe(expected);
  });

  it.each([[""], [" \t\n"], [null], [{ text: "release" }]])(
    "loads DMs when the URL's query %j does not open a search",
    (q) => {
      expect(slackPageListTab("dms", slackPageSearchFromUrl({ q }).q)).toBe("dms");
    },
  );
});

describe("slackKnownUnread", () => {
  const read = row("read", threadTs, false, 9);
  const unread = row("unread", threadTs, true, 0);

  it.each([
    ["records only the open tab", {}, "dms", [read, unread, unread], { dms: 2 }],
    ["adds a tab while preserving others", { dms: 2 }, "threads", [unread], { dms: 2, threads: 1 }],
    ["replaces a larger count", { dms: 2, threads: 1 }, "dms", [unread], { dms: 1, threads: 1 }],
    ["records zero for a newly opened empty list", {}, "dms", [], { dms: 0 }],
    ["clears a count when the list becomes empty", { threads: 1 }, "threads", [], { threads: 0 }],
  ] as const)("%s", (_, known, tab, rows, expected) => {
    expect(slackKnownUnread(Object.freeze(known), tab, rows)).toStrictEqual(expected);
  });

  it.each([
    [{ dms: 1, threads: 2 }, "dms", [read, unread]],
    [{ threads: 0 }, "threads", []],
  ] as const)("keeps the same object for %j when the count is unchanged", (known, tab, rows) => {
    expect(slackKnownUnread(known, tab, rows)).toBe(known);
  });
});

describe("slackUnreadRowCount", () => {
  const read = row("read", threadTs, false, 9);
  const unread = row("unread", threadTs, true, 0);
  const unreadWithoutSlackCount = row("unread without count", threadTs, true);

  it("returns zero for empty and all-read lists regardless of Slack's message count", () => {
    expect(slackUnreadRowCount([])).toBe(0);
    expect(slackUnreadRowCount([read])).toBe(0);
  });

  it("counts every unread row even when Slack's message count is zero or missing", () => {
    expect(slackUnreadRowCount([unread])).toBe(1);
    expect(slackUnreadRowCount([unread, unreadWithoutSlackCount])).toBe(2);
  });

  it("counts duplicate unread rows and skips read rows in a mixed list", () => {
    expect(slackUnreadRowCount([unread, read, unread])).toBe(2);
  });
});

describe("slackHeldFreshKeys and groupSlackActivityRows", () => {
  const otherChannel = SlackChannelId.make("C0000000002");
  const inOther = (key: string, unread: boolean): SlackRow => ({
    ...row(key, threadTs, unread),
    ref: { channelId: otherChannel },
  });
  const open = row("open", threadTs, true);
  const openThread = { ...row("open thread", threadTs, true), ref: { channelId, threadTs } };
  const openRead = row("open read", threadTs, false);
  const elsewhere = inOther("elsewhere", true);
  const readElsewhere = inOther("read elsewhere", false);
  const otherKey = "C0000000002";
  const rows = [open, elsewhere, openThread, openRead, readElsewhere];

  it("holds only the unread rows of the selected conversation, none without a selection", () => {
    expect(slackHeldFreshKeys(rows, "C0000000001")).toStrictEqual(new Set(["open"]));
    expect(slackHeldFreshKeys(rows, "C0000000001/1700000000.000100")).toStrictEqual(
      new Set(["open thread"]),
    );
    expect(slackHeldFreshKeys(rows, null)).toStrictEqual(new Set());
  });

  it("adds unread rows that arrive in the selected conversation, and starts over on a new selection", () => {
    const held = { conversationKey: "C0000000001", rowKeys: new Set(["open"]) };
    expect(slackHoldFreshRows(held, [open, elsewhere], "C0000000001")).toBe(held);

    const arrived = { ...row("arrived", threadTs, true), ref: open.ref };
    const grown = slackHoldFreshRows(held, [open, arrived], "C0000000001");
    expect(grown.rowKeys).toStrictEqual(new Set(["open", "arrived"]));
    expect(slackHoldFreshRows(grown, [{ ...open, unread: false }, arrived], "C0000000001")).toBe(
      grown,
    );
    expect(slackHoldFreshRows(grown, [open, elsewhere], otherKey)).toStrictEqual({
      conversationKey: otherKey,
      rowKeys: new Set(["elsewhere"]),
    });
  });

  it("groups by unread alone when nothing is held", () => {
    expect(groupSlackActivityRows(rows, new Set())).toStrictEqual({
      fresh: [open, elsewhere, openThread],
      earlier: [openRead, readElsewhere],
    });
  });

  it("keeps a held row under New and in place after it is seen", () => {
    const seen = { ...open, unread: false };
    expect(
      groupSlackActivityRows([seen, elsewhere, readElsewhere], new Set(["open"])),
    ).toStrictEqual({
      fresh: [seen, elsewhere],
      earlier: [readElsewhere],
    });
    expect(groupSlackActivityRows([seen, elsewhere, readElsewhere], new Set())).toStrictEqual({
      fresh: [elsewhere],
      earlier: [seen, readElsewhere],
    });
  });
});

describe("groupSlackSearchRows", () => {
  const now = new Date(2025, 5, 1, 15, 30);
  const yesterdayMidnight = new Date(2025, 4, 31).getTime() / 1000;
  const todayMidnight = new Date(2025, 5, 1).getTime() / 1000;
  const tomorrowMidnight = new Date(2025, 5, 2).getTime() / 1000;

  it("returns two empty groups for an empty result", () => {
    expect(groupSlackSearchRows([], now)).toStrictEqual({ recent: [], older: [] });
  });

  it("splits at local midnight yesterday, including the exact boundary in recent", () => {
    const before = row("before", SlackTs.make(`${yesterdayMidnight - 1}.999999`));
    const at = row("at", SlackTs.make(`${yesterdayMidnight}.000000`));
    const after = row("after", SlackTs.make(`${yesterdayMidnight}.000001`));
    expect(groupSlackSearchRows([before, at, after], now)).toStrictEqual({
      recent: [at, after],
      older: [before],
    });
  });

  it("uses yesterday's local midnight across a daylight-saving change", () => {
    const afterClockChange = new Date(2025, 2, 10, 14);
    const yesterday = new Date(2025, 2, 9).getTime() / 1000;
    const before = row("before", SlackTs.make(`${yesterday - 1}.999999`));
    const at = row("at", SlackTs.make(`${yesterday}.000000`));
    expect(groupSlackSearchRows([before, at], afterClockChange)).toStrictEqual({
      recent: [at],
      older: [before],
    });
  });

  it("keeps input order and duplicates in each group, including timestamps after now", () => {
    const future = row("future", SlackTs.make(`${tomorrowMidnight}.000000`));
    const today = row("today", SlackTs.make(`${todayMidnight}.000000`));
    const yesterday = row("yesterday", SlackTs.make(`${yesterdayMidnight + 1}.000000`));
    const older = row("older", SlackTs.make(`${yesterdayMidnight - 60}.000000`));
    const oldest = row("oldest", SlackTs.make("0.000000"));
    expect(
      groupSlackSearchRows([today, older, yesterday, oldest, future, older], now),
    ).toStrictEqual({
      recent: [today, yesterday, future],
      older: [older, oldest, older],
    });
    expect(now.getTime()).toBe(new Date(2025, 5, 1, 15, 30).getTime());
  });

  it("returns an empty group when every row lies on the same side of the boundary", () => {
    const recent = row("recent", SlackTs.make(`${yesterdayMidnight}.000000`));
    const older = row("older", SlackTs.make(`${yesterdayMidnight - 1}.000000`));
    expect(groupSlackSearchRows([recent], now)).toStrictEqual({ recent: [recent], older: [] });
    expect(groupSlackSearchRows([older], now)).toStrictEqual({ recent: [], older: [older] });
  });
});

describe("slackRateLimit", () => {
  it("returns the wait Slack asked for, including a zero wait", () => {
    const busy = (retryAfterSeconds: number) =>
      new SlackError({ reason: "rate-limited", message: "busy", retryAfterSeconds });
    expect(slackRateLimit(busy(30))).toStrictEqual({ retryAfterSeconds: 30 });
    expect(slackRateLimit(busy(0))).toStrictEqual({ retryAfterSeconds: 0 });
  });

  it("returns an unknown wait for a rate-limited error without one", () => {
    expect(
      slackRateLimit(new SlackError({ reason: "rate-limited", message: "busy" })),
    ).toStrictEqual({ retryAfterSeconds: undefined });
  });

  it.each(["failed", "unavailable", "not-found", "unauthenticated"] as const)(
    "returns null for a Slack error with reason %s",
    (reason) => {
      expect(slackRateLimit(new SlackError({ reason, message: "nope" }))).toBeNull();
    },
  );

  it("returns null for a dropped connection and for no error at all", () => {
    expect(
      slackRateLimit(
        new EnvironmentRpcUnavailableError({ environmentId: "environment", message: "offline" }),
      ),
    ).toBeNull();
    expect(slackRateLimit(null)).toBeNull();
    expect(slackRateLimit(undefined)).toBeNull();
    expect(slackRateLimit({ reason: "rate-limited" })).toBeNull();
  });
});

describe("slackEnvironmentChoice", () => {
  const primary = EnvironmentId.make("primary");
  const secondary = EnvironmentId.make("secondary");
  const tertiary = EnvironmentId.make("tertiary");
  const entry = (
    environmentId: EnvironmentId,
    slackGateway: boolean | undefined,
    connected = true,
  ) => ({ environmentId, slackGateway, connected });

  it.each([
    ["primary has the gateway", primary, [entry(secondary, true), entry(primary, true)], primary],
    [
      "only a secondary has it",
      primary,
      [entry(primary, false), entry(secondary, true)],
      secondary,
    ],
    [
      "the first of several secondaries wins",
      primary,
      [entry(primary, false), entry(secondary, true), entry(tertiary, true)],
      secondary,
    ],
    [
      "none has it, so the primary stays to explain the missing tool",
      primary,
      [entry(secondary, false), entry(primary, false)],
      primary,
    ],
    [
      "all report nothing, so the primary stays",
      primary,
      [entry(secondary, undefined), entry(primary, undefined)],
      primary,
    ],
    [
      "an unknown primary never beats a secondary that has it",
      primary,
      [entry(primary, undefined), entry(secondary, true)],
      secondary,
    ],
    [
      "no primary and none has it, so the first connected stays",
      null,
      [entry(secondary, false), entry(tertiary, false)],
      secondary,
    ],
    [
      "no primary, a later one has it",
      null,
      [entry(secondary, false), entry(tertiary, true)],
      tertiary,
    ],
    [
      "a primary that is not listed is not chosen over a capable one",
      primary,
      [entry(secondary, true)],
      secondary,
    ],
    [
      "a primary that is not listed stays when none has it",
      primary,
      [entry(secondary, false)],
      primary,
    ],
    ["no environments", null, [], null],
    ["a primary and nothing listed", primary, [], primary],
  ] as const)("%s", (_name, primaryId, known, expected) => {
    expect(slackEnvironmentChoice(primaryId, known).environmentId).toBe(expected);
  });

  it.each([
    [
      "a primary that had the gateway and dropped stays chosen over a connected one",
      primary,
      [entry(secondary, true), entry(primary, true, false)],
      { environmentId: primary, unavailable: true },
    ],
    [
      "a secondary that had the gateway and dropped stays chosen when it comes first",
      null,
      [entry(secondary, true, false), entry(tertiary, true)],
      { environmentId: secondary, unavailable: true },
    ],
    [
      "the same environment is chosen again, connected, once it reconnects",
      primary,
      [entry(secondary, true), entry(primary, true)],
      { environmentId: primary, unavailable: false },
    ],
    [
      "a dropped environment never seen with a gateway does not hold the choice",
      primary,
      [entry(primary, undefined, false), entry(secondary, true)],
      { environmentId: secondary, unavailable: false },
    ],
    [
      "a dropped environment known to lack the gateway does not hold the choice",
      primary,
      [entry(primary, false, false), entry(secondary, true)],
      { environmentId: secondary, unavailable: false },
    ],
    [
      "no gateway anywhere keeps the first connected one rather than a dropped one",
      null,
      [entry(secondary, undefined, false), entry(tertiary, false)],
      { environmentId: tertiary, unavailable: false },
    ],
    [
      "no gateway anywhere and a dropped primary keeps the primary, resolving as before",
      primary,
      [entry(primary, undefined, false), entry(secondary, false)],
      { environmentId: primary, unavailable: false },
    ],
    ["nothing known has no choice", null, [], { environmentId: null, unavailable: false }],
  ] as const)("%s", (_name, primaryId, known, expected) => {
    expect(slackEnvironmentChoice(primaryId, known)).toEqual(expected);
  });
});

describe("slackSettingsLink", () => {
  const work = EnvironmentId.make("work");

  it("opens the Slack section of source control settings", () => {
    const link = slackSettingsLink(work);
    expect(link.to).toBe("/settings/source-control");
    expect(link.hash).toBe("slack");
  });

  it("carries the Slack environment as the settings scope, so a save writes only that server", () => {
    const personal = EnvironmentId.make("personal");
    const environments = [
      { environmentId: personal, label: "Personal" },
      { environmentId: work, label: "Work" },
    ];
    const scope = resolveSettingsScope(
      validateSettingsRouteSearch({ ...slackSettingsLink(work).search }),
      [],
      environments,
    );
    expect(scope.kind).toBe("environment");
    expect(scope.environmentIds).toEqual([work]);
  });
});
