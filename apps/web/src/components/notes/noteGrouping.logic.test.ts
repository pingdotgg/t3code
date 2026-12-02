import { describe, expect, it } from "vite-plus/test";

import { groupNotesByDay, noteDayKey, type GroupableNote } from "./noteGrouping.logic";

const utc = { now: new Date("2026-07-18T12:00:00Z"), timeZone: "UTC" };

function note(
  key: string,
  createdAt: string,
  repository?: string,
  category: GroupableNote["state"]["category"] = "open",
) {
  return { key, createdAt, repository, state: { category } };
}

describe("noteDayKey", () => {
  it.each([
    { timeZone: "UTC", expected: "2026-01-02" },
    { timeZone: "America/Los_Angeles", expected: "2026-01-01" },
  ])("returns the zero-padded local day in $timeZone", ({ timeZone, expected }) => {
    expect(noteDayKey("2026-01-02T02:30:00Z", timeZone)).toBe(expected);
  });

  it("keeps four year digits when the formatter returns a short year", () => {
    expect(noteDayKey("0099-01-02T02:30:00Z", "UTC")).toBe("0099-01-02");
  });

  it.each(["", "invalid date"])(
    "rejects %j as a timestamp instead of inventing a day",
    (createdAt) => {
      expect(() => noteDayKey(createdAt, "UTC")).toThrow(RangeError);
    },
  );

  it("rejects an invalid time zone instead of using UTC", () => {
    expect(() => noteDayKey("2026-07-18T12:00:00Z", "Invalid/Zone")).toThrow(RangeError);
  });
});

describe("groupNotesByDay", () => {
  it("returns no day groups when there are no notes", () => {
    expect(groupNotesByDay([], utc)).toStrictEqual([]);
  });

  it("orders days newest first and classifies today, yesterday, and three days before", () => {
    const earlier = note("earlier", "2026-07-15T09:00:00Z");
    const yesterday = note("yesterday", "2026-07-17T09:00:00Z");
    const today = note("today", "2026-07-18T18:00:00Z");

    expect(groupNotesByDay([earlier, today, yesterday], utc)).toStrictEqual([
      {
        day: { kind: "today", date: "2026-07-18" },
        open: [{ repository: null, rows: [today] }],
        done: [],
      },
      {
        day: { kind: "yesterday", date: "2026-07-17" },
        open: [{ repository: null, rows: [yesterday] }],
        done: [],
      },
      {
        day: { kind: "earlier", date: "2026-07-15" },
        open: [{ repository: null, rows: [earlier] }],
        done: [],
      },
    ]);
  });

  it("classifies the next day as earlier and leaves other empty days out", () => {
    const tomorrow = note("tomorrow", "2026-07-19T00:00:00Z");

    expect(groupNotesByDay([tomorrow], utc)).toStrictEqual([
      {
        day: { kind: "earlier", date: "2026-07-19" },
        open: [{ repository: null, rows: [tomorrow] }],
        done: [],
      },
    ]);
  });

  it("puts notes 40 minutes apart on different local days even when UTC shares a day", () => {
    const beforeMidnight = note("before", "2026-07-17T14:30:00Z");
    const afterMidnight = note("after", "2026-07-17T15:10:00Z");

    expect(
      groupNotesByDay([beforeMidnight, afterMidnight], {
        now: new Date("2026-07-17T15:30:00Z"),
        timeZone: "Asia/Tokyo",
      }),
    ).toStrictEqual([
      {
        day: { kind: "today", date: "2026-07-18" },
        open: [{ repository: null, rows: [afterMidnight] }],
        done: [],
      },
      {
        day: { kind: "yesterday", date: "2026-07-17" },
        open: [{ repository: null, rows: [beforeMidnight] }],
        done: [],
      },
    ]);
  });

  it.each([
    {
      label: "a spring-forward day",
      now: "2026-03-09T04:30:00Z",
      createdAt: "2026-03-08T16:00:00Z",
      date: "2026-03-08",
    },
    {
      label: "a fall-back day",
      now: "2026-11-02T04:30:00Z",
      createdAt: "2026-10-31T16:00:00Z",
      date: "2026-10-31",
    },
    {
      label: "a leap day",
      now: "2028-03-01T05:30:00Z",
      createdAt: "2028-02-29T16:00:00Z",
      date: "2028-02-29",
    },
    {
      label: "the end of a year",
      now: "2027-01-01T05:30:00Z",
      createdAt: "2026-12-31T16:00:00Z",
      date: "2026-12-31",
    },
  ])("finds yesterday across $label by calendar date", ({ now, createdAt, date }) => {
    const row = note("yesterday", createdAt);

    expect(
      groupNotesByDay([row], { now: new Date(now), timeZone: "America/New_York" }),
    ).toStrictEqual([
      { day: { kind: "yesterday", date }, open: [{ repository: null, rows: [row] }], done: [] },
    ]);
  });

  it("orders named repositories acme/widgets and mayberuk/rucode before the null group", () => {
    const unnamed = note("unassigned", "2026-07-18T09:00:00Z");
    const rucode = note("rucode", "2026-07-18T10:00:00Z", "mayberuk/rucode");
    const widgets = note("widgets", "2026-07-18T11:00:00Z", "acme/widgets");

    expect(groupNotesByDay([unnamed, rucode, widgets], utc)).toStrictEqual([
      {
        day: { kind: "today", date: "2026-07-18" },
        open: [
          { repository: "acme/widgets", rows: [widgets] },
          { repository: "mayberuk/rucode", rows: [rucode] },
          { repository: null, rows: [unnamed] },
        ],
        done: [],
      },
    ]);
  });

  it("orders repository names by locale across cases and omits the empty null group", () => {
    const zebra = note("zebra", "2026-07-18T09:00:00Z", "Zebra/tools");
    const acme = note("acme", "2026-07-18T10:00:00Z", "acme/widgets");

    expect(groupNotesByDay([zebra, acme], utc)).toStrictEqual([
      {
        day: { kind: "today", date: "2026-07-18" },
        open: [
          { repository: "acme/widgets", rows: [acme] },
          { repository: "Zebra/tools", rows: [zebra] },
        ],
        done: [],
      },
    ]);
  });

  it("moves closed notes to Done and drops a repository after its last open note closes", () => {
    const widgets = note("widgets", "2026-07-18T10:00:00Z", "acme/widgets");
    const rucode = note("rucode", "2026-07-18T09:00:00Z", "mayberuk/rucode");
    const closedRucode = { ...rucode, state: { category: "closed" as const } };
    const closedWidgets = note("shipped", "2026-07-18T11:00:00Z", "acme/widgets", "closed");

    expect(groupNotesByDay([widgets, rucode], utc)).toStrictEqual([
      {
        day: { kind: "today", date: "2026-07-18" },
        open: [
          { repository: "acme/widgets", rows: [widgets] },
          { repository: "mayberuk/rucode", rows: [rucode] },
        ],
        done: [],
      },
    ]);
    expect(groupNotesByDay([widgets, closedRucode, closedWidgets], utc)).toStrictEqual([
      {
        day: { kind: "today", date: "2026-07-18" },
        open: [{ repository: "acme/widgets", rows: [widgets] }],
        done: [closedRucode, closedWidgets],
      },
    ]);
  });

  it("keeps a day with only closed notes and no repository group", () => {
    const today = note("today", "2026-07-18T09:00:00Z", "acme/widgets");
    const done = note("done", "2026-07-17T09:00:00Z", undefined, "closed");

    expect(groupNotesByDay([done, today], utc)).toStrictEqual([
      {
        day: { kind: "today", date: "2026-07-18" },
        open: [{ repository: "acme/widgets", rows: [today] }],
        done: [],
      },
      { day: { kind: "yesterday", date: "2026-07-17" }, open: [], done: [done] },
    ]);
  });

  it.each(["open", "closed"] as const)(
    "orders %s rows by instant, preserving equal-time input order and duplicate rows",
    (category) => {
      const late = note("late", "2026-07-18T12:00:00Z", "acme/widgets", category);
      const first = note("first", "2026-07-18T10:00:00-01:00", "acme/widgets", category);
      const second = note("second", "2026-07-18T09:00:00-02:00", "acme/widgets", category);
      const early = note("early", "2026-07-18T12:30:00+02:00", "acme/widgets", category);
      const input = Object.freeze([late, first, second, early, first]);
      const ordered = [early, first, second, first, late];

      expect(groupNotesByDay(input, utc)).toStrictEqual([
        {
          day: { kind: "today", date: "2026-07-18" },
          open: category === "open" ? [{ repository: "acme/widgets", rows: ordered }] : [],
          done: category === "closed" ? ordered : [],
        },
      ]);
    },
  );

  it("rejects a malformed creation timestamp instead of dropping the row", () => {
    expect(() => groupNotesByDay([note("invalid", "invalid date")], utc)).toThrow(RangeError);
  });

  it("rejects an invalid now instead of classifying against the current clock", () => {
    const row = note("today", "2026-07-18T09:00:00Z");

    expect(() => groupNotesByDay([row], { ...utc, now: new Date(Number.NaN) })).toThrow(RangeError);
  });
});
