// oxlint-disable effecttsgo/global-date -- Tests exercise the local calendar.
import type { PingFeature } from "@t3tools/contracts/pingFeatures";
import { describe, expect, it } from "vite-plus/test";

import {
  matchPingCommands,
  parsePingCommand,
  parsePingStatus,
  pingCommandQuery,
  pingCommandsFor,
  pingPeopleNamed,
  type PingCommandContext,
} from "./pingCommands.ts";
import { pingBotCommands } from "./pingEmoji.ts";
import { parsePingReminder, parsePingTime } from "./pingCommandTimes.ts";
import {
  pingGroupHighlights,
  pingGroupMentionFields,
  pingGroupMentionsIn,
  pingGroupTargets,
  type PingGroupTarget,
} from "./pingMentions.ts";

const context = (
  kind: PingCommandContext["kind"],
  on: ReadonlyArray<PingFeature> = [],
  orgAdmin = false,
): PingCommandContext => ({ kind, orgAdmin, isOn: (feature) => on.includes(feature) });
const names = (...args: Parameters<typeof pingCommandsFor>) =>
  pingCommandsFor(...args).map((command) => command.name);

describe("slash commands", () => {
  it("offers only what works here and what this client can run", () => {
    const all = () => true;
    const dm = names(context("confidential"), all);
    expect(dm).not.toEqual(expect.arrayContaining(["topic"]));
    expect(dm.filter((name) => ["remind", "huddle", "archive", "leave"].includes(name))).toEqual(
      [],
    );
    expect(names(context("public", ["later", "huddles"], true), all)).toEqual(
      expect.arrayContaining(["remind", "huddle", "archive", "leave", "topic"]),
    );
    expect(names(context("public", ["summaries"]), all)).toContain("summarize");
    expect(names(context("public"), all)).not.toContain("summarize");
    expect(names(context("confidential", ["summaries"]), all)).not.toContain("summarize");
    // Huddles on, but nothing here starts one yet.
    expect(names(context("public", ["huddles"]), (id) => id !== "huddle")).not.toContain("huddle");
  });

  it("keeps every built-in name from bots, also where the command isn't offered", () => {
    const everything = ["later", "huddles", "summaries"] as const;
    const reserved = names(context("public", everything, true), () => true);
    const bot = "b".repeat(64);
    const command = (name: string) => ({ name, args: "", help: "From a bot" });
    expect(
      pingBotCommands([{ bot, commands: [...reserved, "deploy"].map(command) }]).map(
        ({ name }) => name,
      ),
    ).toEqual(["deploy"]);
  });

  it("opens the menu only for a name at the very start, exact match first", () => {
    expect(pingCommandQuery("/", 1)).toBe("");
    expect(pingCommandQuery("/Re", 3)).toBe("re");
    expect(pingCommandQuery("/remind me", 10)).toBeNull();
    expect(pingCommandQuery("/remind", 3)).toBeNull();
    expect(pingCommandQuery("see /re", 7)).toBeNull();
    const commands = pingCommandsFor(context("public"), () => true);
    expect(matchPingCommands("me", commands).map((command) => command.name)).toEqual([
      "me",
      "mentions",
      "rename",
    ]);
  });

  it("takes only /word as a command, so paths and escaped slashes are messages", () => {
    const commands = pingCommandsFor(context("public"), () => true);
    expect(parsePingCommand("/topic  Launch week ", commands)).toMatchObject({
      command: { id: "topic" },
      args: "Launch week",
    });
    expect(parsePingCommand("/nope now", commands)).toEqual({ command: null, name: "nope" });
    for (const text of [
      "/usr/bin is missing",
      "/media/a.png",
      "/index.html",
      "//",
      " /away",
      "/",
      "and /away",
    ])
      expect(parsePingCommand(text, commands)).toBeNull();
  });

  it("never lets a mistyped command through as a message", () => {
    const commands = pingCommandsFor(context("public"), () => true);
    for (const [text, name] of [
      ["/dnd30m", "dnd30m"],
      ["/remind_me call HR at 3pm", "remind_me"],
      ["/remind_me: call HR at 3pm", "remind_me:"],
      ["/status:palm_tree: out", "status:palm_tree:"],
      ["/away.", "away."],
      ["/dnd—1h", "dnd—1h"],
    ])
      expect(parsePingCommand(text!, commands)).toEqual({ command: null, name });
  });

  it("reads a status's emoji as a character or a shortcode", () => {
    const emojiOf = (code: string) => (code === "palm_tree" ? "🌴" : undefined);
    const status = (emoji: string | null, text: string) => ({
      emoji,
      text,
      expiresAt: null,
      dnd: false,
    });
    expect(parsePingStatus("🥪 Lunch", emojiOf)).toEqual(status("🥪", "Lunch"));
    expect(parsePingStatus(":palm_tree: Away until Monday", emojiOf)).toEqual(
      status("🌴", "Away until Monday"),
    );
    expect(parsePingStatus("In a meeting", emojiOf)).toEqual(status(null, "In a meeting"));
    expect(parsePingStatus("clear", emojiOf)).toBeNull();
    expect(parsePingStatus("x".repeat(101), emojiOf)).toBe("too-long");
  });
});

describe("people a command names", () => {
  const overview = {
    me: "m".repeat(64),
    people: [
      { pubkey: "a".repeat(64), displayName: "Ann" },
      { pubkey: "b".repeat(64), displayName: "Ann Lee" },
    ],
  };

  it("takes the longest name and says what named nobody", () => {
    const named = (args: string) => {
      const { people, rest } = pingPeopleNamed(args, overview, []);
      return { people: people.map((person) => person.displayName), rest };
    };
    expect(named("@ann lee, @Ann and @Bo")).toEqual({ people: ["Ann Lee", "Ann"], rest: "@bo" });
    expect(named("@Ann and @Ann Lee")).toMatchObject({ rest: "" });
    expect(named("Ann")).toEqual({ people: [], rest: "ann" });
  });
});

describe("command times", () => {
  /** Wednesday 2026-12-30, 14:00 where the person is. */
  const now = new Date(2026, 11, 30, 14, 0);
  const local = (day: number, hours: number, minutes = 0) =>
    new Date(2026, 11, day, hours, minutes).getTime();

  it.each([
    ["in 20 minutes", local(30, 14, 20)],
    ["1h 30m", local(30, 15, 30)],
    ["an hour", local(30, 15)],
    ["3 days", local(33, 14)],
    ["at 3pm", local(30, 15)],
    ["9am", local(31, 9)],
    ["at 3", local(30, 15)],
    ["15:30", local(30, 15, 30)],
    ["tomorrow", local(31, 9)],
    ["tomorrow at 3", local(31, 15)],
    ["10:15 tomorrow", local(31, 10, 15)],
    ["friday at 10am", local(32, 10)],
    ["wednesday", local(37, 9)],
    ["next week", local(35, 9)],
    ["tonight", local(30, 20)],
  ])("understands %s", (phrase, expected) => {
    expect(parsePingTime(phrase, now)).toBe(expected);
  });

  it.each(["", "soon", "today at 9am", "25:00", "in 0 minutes", "13pm", "5 bananas"])(
    "doesn't guess at %j",
    (phrase) => {
      expect(parsePingTime(phrase, now)).toBeNull();
    },
  );

  it("finds the time at either end of a reminder", () => {
    expect(parsePingReminder("to send the notes tomorrow at 9am", now)).toEqual({
      what: "send the notes",
      at: local(31, 9),
    });
    expect(parsePingReminder("in 5 minutes to call Ann", now)).toEqual({
      what: "call Ann",
      at: local(30, 14, 5),
    });
    expect(parsePingReminder("call Ann", now)).toBeNull();
    expect(parsePingReminder("tomorrow", now)).toBeNull();
  });
});

describe("group mentions", () => {
  const key = (letter: string) => letter.repeat(64);
  const [me, ann, bot, raj] = [key("a"), key("b"), key("c"), key("d")];
  const overview = {
    me,
    people: [
      { pubkey: me, displayName: "Me" },
      { pubkey: ann, displayName: "Channel Ops" },
      { pubkey: bot, displayName: "Helper", bot: true as const },
      { pubkey: raj, displayName: "Raj" },
    ],
    userGroups: [{ id: "g1", name: "Eng", handle: "eng", members: [me, raj, key("e")] }],
  };
  const channel = { kind: "public" as const, members: [me, ann, bot, raj] };
  const targets = (patch: object = {}): ReadonlyArray<PingGroupTarget> =>
    pingGroupTargets({
      overview,
      channel: { ...channel, ...patch },
      presence: { [raj]: { status: "online", until: 2 }, [ann]: { status: "away", until: 2 } },
      now: 1,
    });

  it("counts who each one notifies, never this person or a bot", () => {
    expect(targets().map(({ handle, count }) => [handle, count])).toEqual([
      ["channel", 2],
      ["here", 1],
      ["everyone", 2],
      ["eng", 1],
    ]);
    expect(targets({ kind: "dm" })).toEqual([]);
  });

  it("leaves mentioning everyone to admins where the channel says so", () => {
    const handles = (admin: boolean) =>
      targets({ mentionAll: "admins", admin }).map((target) => target.handle);
    expect(handles(false)).toEqual(["eng"]);
    expect(handles(true)).toContain("channel");
  });

  it("sends the widest one a draft names, and not one inside a person's name", () => {
    const fields = (draft: string) =>
      pingGroupMentionFields(pingGroupMentionsIn(draft, targets(), [overview.people[1]!]));
    expect(fields("@here and @Everyone, look")).toEqual({ groupMention: "everyone" });
    expect(fields("ask @eng")).toEqual({ userGroups: ["g1"] });
    for (const text of ["@Channel Ops hi", "me@here.test", "@here.test", "@channels", "@eng-leads"])
      expect(fields(text)).toEqual({});
  });

  it("marks a group as the reader's only when they are in it, and never on their own message", () => {
    const [laptop, ops] = [key("f"), { id: "g2", handle: "ops" }];
    const eng = { id: "g1", handle: "eng" };
    const people = [...overview.people, { pubkey: laptop, displayName: "Me", sameAs: me }];
    const mine = (
      message: Partial<Parameters<typeof pingGroupHighlights>[0]>,
      userGroups?: typeof overview.userGroups,
    ) =>
      pingGroupHighlights(
        { author: ann, content: "", ...message },
        { me, people, ...(userGroups ? { userGroups } : {}) },
      ).flatMap(({ handle, self }) => (self ? [handle] : []));
    expect(mine({ groupMention: "channel" })).toEqual(["channel"]);
    for (const author of [me, laptop])
      expect(mine({ author, groupMention: "channel", userGroups: [eng] })).toEqual([]);

    // An org admin knows who is in each group.
    const known = [...overview.userGroups, { ...ops, name: "Ops", members: [raj] }];
    expect(mine({ mentions: [me, raj], userGroups: [eng, ops] }, known)).toEqual(["eng"]);

    // Anyone else can tell only when nothing but the group explains their mention.
    expect(mine({ content: "@eng hi", mentions: [me], userGroups: [eng] })).toEqual(["eng"]);
    expect(mine({ content: "@eng @Me hi", mentions: [me], userGroups: [eng] })).toEqual([]);
    expect(mine({ content: "@eng @ops", mentions: [me], userGroups: [eng, ops] })).toEqual([]);
    expect(mine({ content: "@eng hi", mentions: [raj], userGroups: [eng] })).toEqual([]);
  });
});
