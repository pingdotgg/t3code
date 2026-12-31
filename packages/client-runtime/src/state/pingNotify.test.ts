import type { PingNotificationSchedule } from "@t3tools/contracts/pingState";
import type { TeamRelayChatChannel, TeamRelayChatMessage } from "@t3tools/contracts/teamRelayChat";
import { pingKeywordMatcher } from "@t3tools/shared/pingKeywords";
import { describe, expect, it } from "vite-plus/test";

import {
  isInPingSchedule,
  markPingKeywords,
  notificationPrefsChange,
  pingNotify,
  pingPausePresets,
  readPingNotificationPrefs,
  type PingIncomingMessage,
  type PingNotificationPrefs,
  type PingNotifySettings,
} from "./pingNotify.ts";

const key = (char: string) => char.repeat(64);
const ME = key("a");
const ANN = key("b");
const BOT = key("c");

const message = (
  id: string,
  createdAt: number,
  extra: Partial<TeamRelayChatMessage> = {},
): TeamRelayChatMessage => ({
  id,
  author: ANN,
  createdAt,
  content: "hello",
  edited: false,
  attachments: [],
  ...extra,
});

const channel = (
  extra: Partial<TeamRelayChatChannel> & { groupId: string },
): TeamRelayChatChannel => ({
  name: extra.groupId,
  kind: "public",
  member: true,
  members: [ME, ANN],
  lastActivityAt: 0,
  ...extra,
});

describe("pingNotify", () => {
  const PEER = key("d");
  const MY_OTHER_KEY = key("e");
  const NOW = 1_000;
  const people = [
    { pubkey: ANN, displayName: "Ann" },
    { pubkey: BOT, displayName: "Helper", bot: true as const },
    { pubkey: MY_OTHER_KEY, displayName: "Me (phone)", sameAs: ME },
  ];
  const view = {
    me: ME,
    people,
    channels: [
      channel({ groupId: "general" }),
      channel({ groupId: "ann-dm", kind: "dm" }),
      channel({ groupId: "lurking", member: false }),
      channel({ groupId: "old", archived: true }),
      channel({ groupId: "read", readCursor: { eventId: key("f"), at: NOW } }),
      channel({ groupId: "my-run", kind: "t3_thread", owner: true }),
      channel({ groupId: "their-run", kind: "t3_thread", owner: false }),
    ],
  };
  const decide = (
    conversationKey: string,
    extra: Partial<TeamRelayChatMessage> = {},
    options: Partial<PingNotifySettings> &
      Partial<Pick<PingIncomingMessage, "inThread" | "groupMentioned">> & {
        readonly now?: number;
      } = {},
  ) => {
    const { inThread = false, groupMentioned, now = NOW, ...settings } = options;
    return pingNotify({
      overview: view,
      event: {
        key: conversationKey,
        message: message(key("9"), NOW, extra),
        inThread,
        ...(groupMentioned === undefined ? {} : { groupMentioned }),
      },
      settings: {
        global: "dms-and-mentions",
        overrides: {},
        doNotDisturb: false,
        mutesImported: true,
        synced: null,
        ...settings,
      },
      now,
    });
  };
  const reason = (...input: Parameters<typeof decide>) => decide(...input)?.reason ?? null;

  it("notifies for a DM, a confidential DM, a mention, and a reply in a thread I'm in", () => {
    expect(reason("g:ann-dm")).toBe("dm");
    expect(reason(`c:${PEER}`, { author: PEER })).toBe("dm");
    expect(reason("g:general", { mentions: [ME] })).toBe("mention");
    expect(reason("g:general", { rootId: key("7") }, { inThread: true })).toBe("thread_reply");
  });

  it("stays quiet for plain channel messages and threads I'm not in, unless set to all", () => {
    expect(reason("g:general")).toBeNull();
    expect(reason("g:general", { rootId: key("7") })).toBeNull();
    expect(reason("g:general", {}, { overrides: { "g:general": "all" } })).toBe("channel");
    expect(reason("g:general", {}, { global: "all" })).toBe("channel");
    expect(reason("g:general", { mentions: [ANN] }, { global: "dms-and-mentions" })).toBeNull();
  });

  it("never notifies for my own messages, from any of my keys", () => {
    expect(reason("g:general", { author: ME, mentions: [ME] })).toBeNull();
    expect(reason("g:ann-dm", { author: MY_OTHER_KEY })).toBeNull();
    expect(reason(`c:${PEER}`, { author: ME })).toBeNull();
  });

  it("drops a bot echoing my own shared run, but not a bot in someone else's", () => {
    expect(reason("g:my-run", { author: BOT, mentions: [ME] })).toBeNull();
    expect(reason("g:their-run", { author: BOT, mentions: [ME] })).toBe("mention");
  });

  it("skips messages already read on another device, and old backlog", () => {
    expect(reason("g:read", { mentions: [ME] })).toBeNull();
    expect(reason("g:ann-dm", {}, { global: "all", now: NOW + 10 * 60 })).toBeNull();
  });

  it("skips channels I haven't joined, archived ones and unknown keys", () => {
    expect(reason("g:lurking", { mentions: [ME] })).toBeNull();
    expect(reason("g:old", { mentions: [ME] })).toBeNull();
    expect(reason("g:missing", { mentions: [ME] })).toBeNull();
    expect(reason("nonsense")).toBeNull();
  });

  it("respects muting per conversation and the global off switch", () => {
    expect(reason("g:ann-dm", {}, { overrides: { "g:ann-dm": "nothing" } })).toBeNull();
    expect(
      reason("g:general", { mentions: [ME] }, { overrides: { "g:general": "nothing" } }),
    ).toBeNull();
    expect(reason("g:ann-dm", {}, { overrides: { "g:ann-dm": "mentions" } })).toBeNull();
    expect(reason("g:ann-dm", { mentions: [ME] }, { overrides: { "g:ann-dm": "mentions" } })).toBe(
      "mention",
    );
    expect(reason("g:ann-dm", { mentions: [ME] }, { global: "off" })).toBeNull();
  });

  const synced = (
    prefs: Partial<PingNotificationPrefs> = {},
    muted: Record<string, boolean> = {},
  ) => ({ muted: new Map(Object.entries(muted)), prefs: { keywords: [], ...prefs } }) as const;

  it("counts a mention of everyone that reaches me, in any joined channel", () => {
    expect(reason("g:general", {}, { groupMentioned: true })).toBe("mention");
  });

  it("counts whole keywords as mentions, only while they are synced", () => {
    const on = synced({ keywords: ["Deploy", "on call"] });
    expect(reason("g:general", { content: "the DEPLOY is out" }, { synced: on })).toBe("keyword");
    expect(reason("g:general", { content: "who is on  call?" }, { synced: on })).toBe("keyword");
    expect(reason("g:general", { content: "redeployed" }, { synced: on })).toBeNull();
    expect(reason("g:general", { content: "the deploy is out" })).toBeNull();
    // The server can't count these in a confidential message, so no client does.
    expect(
      reason(
        `c:${PEER}`,
        { author: PEER, content: "deploy" },
        { synced: on, overrides: { [`c:${PEER}`]: "mentions" } },
      ),
    ).toBeNull();
    // Mine stay mine, whatever they say.
    expect(reason("g:general", { author: ME, content: "deploy" }, { synced: on })).toBeNull();
  });

  it("keeps a muted conversation quiet, and still counts its mentions and keywords", () => {
    const on = synced({ keywords: ["deploy"] }, { "g:general": true, "g:ann-dm": true });
    expect(decide("g:ann-dm", {}, { synced: on })).toBeNull();
    expect(decide("g:general", { rootId: key("7") }, { synced: on, inThread: true })).toBeNull();
    expect(decide("g:general", { mentions: [ME] }, { synced: on })).toEqual({
      reason: "mention",
      alert: false,
    });
    expect(decide("g:general", { content: "deploy" }, { synced: on })).toEqual({
      reason: "keyword",
      alert: false,
    });
  });

  it("goes by an unmute on another computer over this device's old mute", () => {
    const overrides = { "g:ann-dm": "nothing" } as const;
    expect(decide("g:ann-dm", {}, { overrides, synced: synced() })).toBeNull();
    expect(
      decide("g:ann-dm", {}, { overrides, synced: synced({}, { "g:ann-dm": false }) }),
    ).toEqual({ reason: "dm", alert: true });
    // Its own mute stands until it was brought over, and then only where nobody unmuted it.
    expect(
      decide(
        "g:ann-dm",
        {},
        { overrides, synced: synced({}, { "g:ann-dm": false }), mutesImported: false },
      ),
    ).toBeNull();
  });

  it("counts but doesn't alert during Do Not Disturb, a pause and outside the schedule", () => {
    const quiet = { reason: "dm", alert: false };
    expect(decide("g:ann-dm", {}, { doNotDisturb: true })).toEqual(quiet);
    const paused = synced({ pausedUntil: NOW * 1000 + 1 });
    expect(decide("g:ann-dm", {}, { synced: paused })).toEqual(quiet);
    expect(decide("g:ann-dm", {}, { synced: paused, now: NOW + 1 })).toEqual({
      reason: "dm",
      alert: true,
    });
    // 1970-01-01 was a Thursday, and it is a quarter past midnight.
    const schedule = { days: [4], from: "09:00", to: "17:00", timeZone: "UTC" };
    expect(decide("g:ann-dm", {}, { synced: synced({ schedule }) })).toEqual(quiet);
  });
});

describe("isInPingSchedule", () => {
  const work = (extra: Partial<PingNotificationSchedule> = {}) => ({
    days: [1, 2, 3, 4, 5],
    from: "09:00",
    to: "17:00",
    timeZone: "America/Detroit",
    ...extra,
  });
  const at = (iso: string) => Date.parse(iso);

  it("goes by the schedule's own zone, across a clock change", () => {
    // Detroit is five hours behind UTC in winter and four in summer.
    expect(isInPingSchedule(work(), at("2026-01-05T14:00:00Z"))).toBe(true);
    expect(isInPingSchedule(work(), at("2026-01-05T13:59:00Z"))).toBe(false);
    expect(isInPingSchedule(work(), at("2026-07-06T13:00:00Z"))).toBe(true);
    expect(isInPingSchedule(work(), at("2026-01-05T22:00:00Z"))).toBe(false);
    // Already Saturday in UTC, still Friday there.
    expect(isInPingSchedule(work({ to: "23:00" }), at("2026-01-10T03:00:00Z"))).toBe(true);
  });

  it("counts the hours after midnight to the day they started on", () => {
    const night = work({ days: [5], from: "22:00", to: "06:00", timeZone: "UTC" });
    expect(isInPingSchedule(night, at("2026-01-09T23:00:00Z"))).toBe(true);
    expect(isInPingSchedule(night, at("2026-01-10T05:59:00Z"))).toBe(true);
    expect(isInPingSchedule(night, at("2026-01-10T22:30:00Z"))).toBe(false);
    expect(isInPingSchedule(night, at("2026-01-09T05:00:00Z"))).toBe(false);
  });

  it("notifies rather than staying silent when this device doesn't know the zone", () => {
    expect(isInPingSchedule(work({ timeZone: "Mars/Base" }), at("2026-01-10T03:00:00Z"))).toBe(
      true,
    );
  });
});

it("pauses until 9 in the morning where the person is, over a clock change too", () => {
  // Saturday evening before Detroit moves its clocks forward.
  const ends = new Map(
    pingPausePresets(Date.parse("2026-03-08T01:00:00Z"), "America/Detroit").map(({ id, until }) => [
      id,
      until,
    ]),
  );
  expect(ends.get("1h")).toBe(Date.parse("2026-03-08T02:00:00.000Z"));
  expect(ends.get("tomorrow")).toBe(Date.parse("2026-03-08T13:00:00.000Z"));
  expect(ends.get("monday")).toBe(Date.parse("2026-03-09T13:00:00.000Z"));
});

describe("keywords and preferences", () => {
  it("finds words with marks and punctuation, and says where they are", () => {
    const found = (keywords: ReadonlyArray<string>, text: string) =>
      pingKeywordMatcher(keywords)
        ?.ranges(text)
        .map(({ start, end }) => text.slice(start, end));
    expect(found(["C++", "élan"], "c++ has ÉLAN, not élans")).toEqual(["c++", "ÉLAN"]);
    expect(found(["release", "release notes"], "Release notes for the release")).toEqual([
      "Release notes",
      "release",
    ]);
    // An accent of its own is the same letter; what is marked is the text as it was sent.
    const apart = "Un café".normalize("NFD") + " ici";
    expect(found(["café"], apart)).toEqual(["café".normalize("NFD")]);
    expect(found(["café".normalize("NFD")], "Élan, café")).toEqual(["café"]);
    expect(found(["cafe"], apart)).toEqual([]);
    expect(pingKeywordMatcher(["  "])).toBeNull();
  });

  it("marks keywords as mentions of this person and leaves real mentions whole", () => {
    const parts = [
      { text: "The deploy for ", mention: false, start: 0 },
      { text: "@Deploy Bot", mention: true, start: 15 },
    ];
    expect(markPingKeywords(parts, pingKeywordMatcher(["deploy"])!)).toEqual([
      { text: "The ", mention: false, start: 0 },
      { text: "deploy", mention: true, start: 4, self: true },
      { text: " for ", mention: false, start: 10 },
      parts[1],
    ]);
  });

  it("keeps a pause, a schedule and keywords that different computers set at the same time", () => {
    const schedule = { days: [1], from: "09:00", to: "17:00", timeZone: "UTC" };
    const saved = [
      notificationPrefsChange({ schedule }),
      notificationPrefsChange({ pausedUntil: 5 }),
      notificationPrefsChange({ keywords: [" deploy ", "Deploy", ""] }),
    ].flatMap((changes, updatedAt) =>
      changes.map((change) => [change.id, { ...change, updatedAt }] as const),
    );
    expect(readPingNotificationPrefs(Object.fromEntries(saved))).toEqual({
      schedule,
      pausedUntil: 5,
      keywords: ["deploy"],
    });
  });

  it("takes a pause away without touching the rest", () => {
    expect(notificationPrefsChange({ pausedUntil: undefined })).toEqual([
      { id: "pause", value: null },
    ]);
  });
});
