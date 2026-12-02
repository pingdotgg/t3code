import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  KIN_TEXT_LOCALE,
  KinPersonId,
  type KinFollowUp,
  type KinWatchLine,
  type KinWatchLogLook,
} from "@t3tools/contracts";

import {
  kinFollowUpView,
  kinHeldFollowUps,
  kinHeldFollowUpsLine,
  KIN_WATCH_LOG_INTRO,
  KIN_WATCH_LOG_TITLE,
  kinWatchAbout,
  kinWatchLimitFrom,
  kinWatchLimitLine,
  kinWatchLine,
  kinWatchLogDay,
  kinWatchLogDaySummary,
  kinWatchLogHeld,
  kinWatchLogLines,
  kinWatchEmptyLine,
} from "./kinWatches.ts";

// Every time below is read in Kolkata (UTC+05:30), whatever zone the test runs in.
const words = { zone: "Asia/Kolkata", locale: KIN_TEXT_LOCALE };
const at = (time: string, day = "2026-11-25") => `${day}T${time}:00+05:30`;
const now = Date.parse(at("14:20"));

const open: KinWatchLine = {
  watchId: "w1",
  kind: "invoice_paid",
  about: "Brightwell Labs' INV-11",
  state: "open",
  lookedAt: at("14:10"),
  nextLookAt: at("14:55"),
  lastOutcome: "nothing_new",
  lastLine: "nothing new",
  looking: false,
  aside: null,
  closedAt: null,
  closedHow: null,
  closedBy: null,
};

describe("the watch line", () => {
  it.each<[string, Partial<KinWatchLine>, number, string | null, ReadonlyArray<string>]>([
    [
      "open, nothing new",
      {},
      now,
      "Avalon Flow is watching for the payment · looked 14:10, nothing new · next look about 14:55",
      ["look", "stop"],
    ],
    [
      "looked on another day",
      { lookedAt: at("23:40", "2026-11-23"), nextLookAt: at("09:10", "2026-11-26") },
      now,
      "Avalon Flow is watching for the payment · looked Mon 23:40, nothing new · next look about Thu 09:10",
      ["look", "stop"],
    ],
    [
      "never looked yet",
      { lookedAt: null, lastOutcome: null, lastLine: null },
      now,
      "Avalon Flow is watching for the payment · next look about 14:55",
      ["look", "stop"],
    ],
    [
      "a code problem",
      { kind: "task_out", lastOutcome: "problem", lastLine: "the work failed" },
      now,
      "Avalon Flow is watching this work · 14:10: the work failed · next look about 14:55",
      ["look", "stop"],
    ],
    [
      "can't tell",
      {
        lastOutcome: "cant_tell",
        lastLine: "no mail account that gets bank alerts is connected",
      },
      now,
      "Avalon Flow is watching for the payment · can't check yet: no mail account that gets bank alerts is connected",
      ["look", "stop"],
    ],
    [
      "the daily limit",
      { lastOutcome: "skipped_limit" },
      now,
      "Avalon Flow is watching for the payment · next look after today's daily limit resets",
      ["look", "stop"],
    ],
    ["looking", { looking: true }, now, "Avalon Flow is looking now", ["stop"]],
    [
      "set aside to a day",
      { aside: { until: at("00:00", "2026-12-04") } },
      now,
      "Avalon Flow will look again after the hold ends on 4 Dec",
      ["stop"],
    ],
    [
      "set aside until lifted",
      { aside: { until: null } },
      now,
      "Avalon Flow will look again after the hold is lifted",
      ["stop"],
    ],
    [
      "closed",
      {
        state: "closed",
        closedAt: at("11:05"),
        closedHow: "INV-11 was paid on 25 Nov",
        closedBy: { kind: "code", name: null, you: false },
      },
      now,
      "Avalon Flow stopped watching: INV-11 was paid on 25 Nov",
      ["again"],
    ],
    [
      "stopped by the reader",
      {
        state: "stopped",
        closedAt: at("11:05"),
        closedBy: { kind: "person", name: "Rhea", you: true },
      },
      now,
      "You stopped Avalon Flow watching this",
      ["again"],
    ],
    [
      "stopped by someone else",
      {
        state: "stopped",
        closedAt: at("11:05"),
        closedBy: { kind: "person", name: "Arjun", you: false },
      },
      now,
      "Arjun stopped Avalon Flow watching this",
      ["again"],
    ],
    [
      "closed more than 3 days ago",
      { state: "closed", closedAt: at("11:05", "2026-11-21"), closedHow: "INV-11 was paid" },
      now,
      null,
      [],
    ],
  ])("%s", (_name, patch, when, text, actions) => {
    const line = kinWatchLine({ ...open, ...patch }, when, words);
    expect(line?.text ?? null).toBe(text);
    expect(line?.actions ?? []).toEqual(actions);
  });

  it.each([
    ["invoice_paid", "", "watching for the payment"],
    ["reply_owed", "Ana", "watching for Ana's reply"],
    ["task_out", "", "watching this work"],
    ["pr", "", "watching for the merge"],
    ["prepare", "the renewal on Tue 2 Dec", "getting ready for the renewal on Tue 2 Dec"],
    [
      "asked",
      "whether Lumen replies about the quote",
      "watching: whether Lumen replies about the quote",
    ],
    ["asked", "x".repeat(130), `watching: ${"x".repeat(120)}`],
  ])("%s about %j reads %j", (kind, about, phrase) => {
    expect(kinWatchAbout({ kind, about })).toBe(phrase);
  });
});

describe("the log", () => {
  const look = (time: string, patch: Partial<KinWatchLogLook> = {}): KinWatchLogLook => ({
    lookId: `l-${time}`,
    at: at(time),
    why: "routine",
    did: "nothing_new",
    outcome: "nothing_new",
    line: "nothing new",
    watchId: "w1",
    kind: "invoice_paid",
    about: "Brightwell Labs' INV-11",
    recordKey: "INV-11",
    ...patch,
  });

  it("reads each row: why it ran, what it did, and a fold of nothing-new looks", () => {
    const rows = [
      {
        _tag: "look" as const,
        look: look("14:10", {
          why: "asked",
          did: "closed",
          outcome: "closed",
          line: "INV-11 was paid on 25 Nov",
        }),
      },
      {
        _tag: "look" as const,
        look: look("13:25", {
          why: "again",
          did: "problem",
          outcome: "problem",
          line: "the work failed",
          kind: "task_out",
          about: "Build the quote page",
        }),
      },
      { _tag: "look" as const, look: look("12:40", { did: "checked_work", kind: "pr" }) },
      {
        _tag: "folded" as const,
        folded: { at: at("11:55"), count: 9, looks: [look("11:55"), look("11:10")] },
      },
    ];
    const read = (lines: ReturnType<typeof kinWatchLogLines>) =>
      lines.map(({ title, detail }) => [title, detail]);
    expect(read(kinWatchLogLines(rows, words))).toEqual([
      ["Brightwell Labs' INV-11", "14:10 · Done: INV-11 was paid on 25 Nov · You asked"],
      ["Build the quote page", "13:25 · Found a problem: the work failed · Second look"],
      ["Brightwell Labs' INV-11", "12:40 · Checked the work: nothing new"],
      ["9 more checks, nothing new", "11:55"],
    ]);
    expect(
      read(
        kinWatchLogLines(
          [{ _tag: "folded", folded: { at: at("03:15"), count: 41, looks: [] } }],
          words,
        ),
      ),
    ).toEqual([["41 checks, nothing new", "03:15"]]);
    expect(read(kinWatchLogLines([{ _tag: "look", look: look("11:10") }], words))).toEqual([
      ["Brightwell Labs' INV-11", "11:10 · Nothing new"],
    ]);
  });

  it("drops a look that repeats the one above it word for word", () => {
    const same = look("18:03", { did: "closed", outcome: "closed", line: "the work ran later" });
    const lines = kinWatchLogLines(
      [
        { _tag: "look", look: same },
        { _tag: "look", look: { ...same, lookId: "again" } },
        { _tag: "look", look: look("17:10") },
      ],
      words,
    );
    expect(lines.map((line) => line.detail)).toEqual([
      "18:03 · Done: the work ran later",
      "17:10 · Nothing new",
    ]);
  });

  it.each([
    ["2026-11-25", "Today"],
    ["2026-11-24", "Yesterday"],
    ["2026-11-20", "Fri 20 Nov"],
  ])("heads %s as %s", (day, heading) => {
    expect(kinWatchLogDay(day, now, words)).toBe(heading);
  });

  it("says the limit, and each empty state", () => {
    expect([KIN_WATCH_LOG_TITLE, KIN_WATCH_LOG_INTRO]).toEqual([
      "What Avalon Flow checked",
      "Avalon Flow checks unfinished work every 45 minutes, day and night.",
    ]);
    expect(kinWatchLimitLine(Date.parse(at("18:20")), words)).toBe(
      "From 18:20 Avalon Flow only did the checks that need no model: today's daily limit was reached.",
    );
    const waited = (time: string) =>
      ({ _tag: "look", look: look(time, { outcome: "skipped_limit" }) }) as const;
    expect(
      kinWatchLimitFrom([waited("19:05"), { _tag: "look", look: look("18:50") }, waited("18:20")]),
    ).toBe(Date.parse(at("18:20")));
    expect(kinWatchLimitFrom([{ _tag: "look", look: look("18:50") }])).toBeNull();
    const empty = { rows: [], earlier: null, nextLookAt: null, watching: 0 };
    expect(kinWatchEmptyLine(empty, { ownerLevel: true, followUps: 0 })).toBe(
      "Avalon Flow isn't checking anything yet. Follow-ups an agent promises show here too.",
    );
    expect(kinWatchEmptyLine(empty, { ownerLevel: false, followUps: 0 })).toBe(
      "Avalon Flow isn't checking anything of yours yet. Follow-ups an agent promises show here too.",
    );
    expect(kinWatchEmptyLine(empty, { ownerLevel: false, followUps: 1 })).toBe(
      "No checks yet today.",
    );
    expect(
      kinWatchEmptyLine(
        { ...empty, watching: 2, nextLookAt: at("14:55") },
        { ownerLevel: true, followUps: 0 },
        words,
      ),
    ).toBe("No checks yet today. The next round is about 14:55.");
  });

  it("folds an earlier day to what Kin did and the checks that found nothing, grey when quiet", () => {
    const did = look("14:10", { did: "closed", outcome: "closed", line: "paid" });
    const folded = { at: at("13:00"), count: 30, looks: [] };
    expect(
      kinWatchLogDaySummary([
        { _tag: "look", look: did },
        { _tag: "look", look: { ...did, lookId: "l-2", did: "checked_work" } },
        { _tag: "folded", folded },
        { _tag: "look", look: look("09:00") },
      ]),
    ).toEqual({ line: "2 things Avalon Flow did · 31 checks, nothing new", quiet: false });
    expect(kinWatchLogDaySummary([{ _tag: "folded", folded }])).toEqual({
      line: "30 checks, nothing new",
      quiet: true,
    });
    expect(kinWatchLogDaySummary([])).toEqual({ line: "Nothing checked", quiet: true });
  });

  it("keeps a day's last list up, saying when it is from, once a read fails", () => {
    const log = { day: "2026-11-25", rows: [], earlier: null, nextLookAt: null, watching: 0 };
    const answered = AsyncResult.success(log, { timestamp: 1_000 });
    expect(kinWatchLogHeld("kept-day", answered)).toEqual({ log, since: null });
    const failed = AsyncResult.failure(Cause.fail("no answer"), {
      previousSuccess: Option.some(answered),
    });
    expect(kinWatchLogHeld("kept-day", failed)).toEqual({ log, since: 1_000 });
    // Opened again on this device: the kept list shows while the read goes, and stays if it fails.
    expect(kinWatchLogHeld("kept-day", AsyncResult.initial(true))).toEqual({ log, since: null });
    expect(kinWatchLogHeld("kept-day", AsyncResult.failure(Cause.fail("no answer")))).toEqual({
      log,
      since: 1_000,
    });
    expect(kinWatchLogHeld("never-read", AsyncResult.failure(Cause.fail("no answer")))).toBeNull();
  });
});

describe("a follow-up", () => {
  const followUp = (patch: Partial<KinFollowUp> = {}) =>
    ({
      itemId: "def-1",
      title: "Check the Tidewater Freight draft",
      dueAt: at("16:30"),
      onDue: "start",
      agent: { agentId: "lead-a", name: "Chief of staff" },
      askedBy: { personId: "zoya", name: "Zoya" },
      ...patch,
    }) as KinFollowUp;
  const rhea = { ownerLevel: true, personId: "rhea" };
  const zoya = { ownerLevel: false, personId: "zoya" };
  const arjun = { ownerLevel: false, personId: "arjun" };

  it("reads what, when, who does it and who asked; a held one waits; only its asker or the owner level stops it", () => {
    expect(kinFollowUpView(followUp(), rhea, words)).toEqual({
      itemId: "def-1",
      title: "Check the Tidewater Freight draft",
      lines: [
        "Due Wed 25 Nov, 16:30. Chief of staff will ask whether to start it.",
        "Asked by Zoya.",
      ],
      stop: true,
    });
    expect(kinFollowUpView(followUp(), zoya, words)).toMatchObject({
      lines: [
        "Due Wed 25 Nov, 16:30. Chief of staff will ask whether to start it.",
        "Asked by you.",
      ],
      stop: true,
    });
    expect(kinFollowUpView(followUp(), arjun, words).stop).toBe(false);
    expect(
      kinFollowUpView(
        followUp({
          title: "",
          onDue: "chase",
          agent: null,
          askedBy: { personId: KinPersonId.make("dev"), name: "Dev", left: true },
          held: { section: "money", sectionName: "Money" },
        }),
        rhea,
        words,
      ),
    ).toMatchObject({
      title: "A follow-up you can't see the details of",
      lines: [
        "Waiting for Money to be switched back on. Avalon Flow will chase it.",
        "Asked by someone who has left.",
      ],
    });
    expect(
      kinFollowUpView(followUp({ onDue: "remind", askedBy: undefined }), arjun, words),
    ).toMatchObject({
      lines: ["Due Wed 25 Nov, 16:30. Chief of staff will send a reminder."],
      stop: false,
    });
    expect(kinFollowUpView(followUp({ onDue: "ask" }), rhea, words).lines[0]).toBe(
      "Due Wed 25 Nov, 16:30. Chief of staff will ask about it.",
    );
  });

  it("counts the held ones by the switch that holds them, for that section's line on Sections", () => {
    const held = kinHeldFollowUps([
      followUp({ held: { section: "clients", sectionName: "Clients" } }),
      followUp(),
      followUp({ held: { section: "money", sectionName: "Money" } }),
      followUp({ held: { section: "clients", sectionName: "Clients" } }),
      followUp({ held: { section: "clients", sectionName: "Clients" } }),
    ]);
    expect(held).toEqual({ clients: 3, money: 1 });
    expect(kinHeldFollowUpsLine(held.clients)).toBe(
      "3 follow-ups are waiting for this to be switched back on.",
    );
    expect(kinHeldFollowUpsLine(held.money)).toBe(
      "1 follow-up is waiting for this to be switched back on.",
    );
    expect(kinHeldFollowUpsLine(held.deals)).toBeNull();
    expect(kinHeldFollowUpsLine(0)).toBeNull();
  });
});
