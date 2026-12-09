import type { IssueHistory } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { replayMoment, replayRows, scrubDays, type ReplayItem } from "./timeTravel.logic";

/** Local times in November 2026; the 2nd is a Monday. */
const nov = (day: number, hour = 10) => new Date(2026, 10, day, hour).getTime();
const iso = (day: number, hour = 10) => new Date(nov(day, hour)).toISOString();
const S6 = "Web App\\Sprint 6";
const S7 = "Web App\\Sprint 7";
const SPRINT = { startDate: "2026-11-02T00:00:00Z", finishDate: "2026-11-13T00:00:00Z" };

interface Row extends ReplayItem {
  readonly key: string;
  readonly history?: IssueHistory;
}

const row = (key: string, fields: Partial<Row>): Row => ({
  key,
  createdAt: iso(1),
  updatedAt: iso(9),
  boardColumn: "Review",
  state: { name: "Active", category: "open" },
  ...fields,
});

const STORY = row("1", {
  history: {
    key: "1",
    revisionCount: 3,
    transitions: [
      { at: iso(1), field: "boardColumn", from: null, to: "To Do" },
      { at: iso(1), field: "state", from: null, to: "New" },
      { at: iso(1), field: "iteration", from: null, to: S7 },
      { at: iso(4), field: "boardColumn", from: "To Do", to: "Doing" },
      { at: iso(4), field: "state", from: "New", to: "Active" },
      { at: iso(9), field: "boardColumn", from: "Doing", to: "Review" },
    ],
  },
});

describe("scrubDays", () => {
  it("runs from the sprint's first day through today", () => {
    expect(scrubDays(SPRINT, nov(5, 15))).toEqual([2, 3, 4, 5].map((day) => nov(day, 0)));
  });

  it("stops at the last day once the sprint has ended", () => {
    expect(scrubDays(SPRINT, nov(25))).toHaveLength(12);
  });

  it("has nothing before the sprint starts or without a start date", () => {
    expect(scrubDays(SPRINT, nov(1))).toEqual([]);
    expect(scrubDays({}, nov(5))).toEqual([]);
  });
});

describe("replayRows", () => {
  const historyOf = (item: Row) => item.history;

  it("puts each card in the column and state it had then", () => {
    const [onFifth] = replayRows([STORY], historyOf, replayMoment(nov(5, 0), nov(11)), S7).rows;
    expect(onFifth).toMatchObject({
      boardColumn: "Doing",
      state: { name: "Active", category: "open" },
      updatedAt: iso(4),
    });
    const [onSecond] = replayRows([STORY], historyOf, replayMoment(nov(2, 0), nov(11)), S7).rows;
    expect(onSecond).toMatchObject({
      boardColumn: "To Do",
      state: { name: "New", category: "open" },
      updatedAt: iso(1),
    });
  });

  it("leaves out cards not yet created, or in another sprint then", () => {
    const later = row("2", {
      createdAt: iso(6),
      history: { key: "2", revisionCount: 0, transitions: [] },
    });
    const moved = row("3", {
      history: {
        key: "3",
        revisionCount: 2,
        transitions: [
          { at: iso(1), field: "iteration", from: null, to: S6 },
          { at: iso(6), field: "iteration", from: S6, to: S7 },
        ],
      },
    });
    const at = replayMoment(nov(5, 0), nov(11));
    expect(replayRows([STORY, later, moved], historyOf, at, S7).rows.map((r) => r.key)).toEqual([
      "1",
    ]);
    // Without a sprint, where a card was planned does not matter.
    expect(replayRows([moved], historyOf, at, null).rows).toHaveLength(1);
  });

  it("keeps a card without history as it is, and counts it", () => {
    const unread = row("4", {});
    const replay = replayRows([unread], historyOf, replayMoment(nov(5, 0), nov(11)), S7);
    expect(replay.rows).toEqual([unread]);
    expect(replay.unreplayed).toBe(1);
  });

  it("drops the board column before the card had one", () => {
    const task = row("5", {
      createdAt: iso(1),
      history: {
        key: "5",
        revisionCount: 1,
        transitions: [{ at: iso(7), field: "boardColumn", from: null, to: "Doing" }],
      },
    });
    const [early] = replayRows([task], historyOf, replayMoment(nov(3, 0), nov(11)), null).rows;
    expect(early).not.toHaveProperty("boardColumn");
  });

  it("shows today as of now", () => {
    expect(replayMoment(nov(11, 0), nov(11, 9))).toBe(nov(11, 9));
    expect(replayMoment(nov(10, 0), nov(11, 9))).toBe(nov(11, 0) - 1);
  });
});
