import type { IssueHistory } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  byAgeOldestFirst,
  columnAgeDays,
  columnFlows,
  formatAverageDays,
  formatOldestDays,
} from "./flowHeat.logic";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-20T12:00:00Z");
const daysAgo = (days: number) => new Date(NOW - days * DAY).toISOString();
const history = (transitions: IssueHistory["transitions"]): IssueHistory => ({
  key: "1",
  revisionCount: transitions.length,
  transitions,
});

describe("columnAgeDays", () => {
  it("is the time since the card's board column last changed", () => {
    const h = history([
      { at: daysAgo(9), field: "boardColumn", from: null, to: "To Do" },
      { at: daysAgo(3), field: "boardColumn", from: "To Do", to: "Doing" },
      { at: daysAgo(1), field: "state", from: "New", to: "Active" },
    ]);
    expect(columnAgeDays({ createdAt: daysAgo(9), boardColumn: "Doing" }, h, NOW)).toBe(3);
  });

  it("follows the state for a card with no board column", () => {
    const h = history([{ at: daysAgo(2), field: "state", from: "New", to: "Active" }]);
    expect(columnAgeDays({ createdAt: daysAgo(9) }, h, NOW)).toBe(2);
  });

  it("falls back to creation, and is unknown without history", () => {
    expect(columnAgeDays({ createdAt: daysAgo(4), boardColumn: "Doing" }, history([]), NOW)).toBe(
      4,
    );
    expect(columnAgeDays({ createdAt: daysAgo(4) }, undefined, NOW)).toBeNull();
  });

  it("measures at a moment in the past for a replay", () => {
    const h = history([
      { at: daysAgo(9), field: "boardColumn", from: null, to: "To Do" },
      { at: daysAgo(3), field: "boardColumn", from: "To Do", to: "Doing" },
    ]);
    expect(columnAgeDays({ createdAt: daysAgo(9), boardColumn: "To Do" }, h, NOW - 5 * DAY)).toBe(
      4,
    );
  });
});

describe("columnFlows", () => {
  const age = (item: number | null) => item;

  it("averages and finds the oldest card per column", () => {
    const [todo, doing] = columnFlows(
      [
        { kind: "incoming", items: [1, 3] },
        { kind: "in-progress", items: [2, null, 9] },
      ],
      age,
    );
    expect(todo).toMatchObject({ averageDays: 2, oldestDays: 3, measured: 2 });
    expect(doing).toMatchObject({ averageDays: 5.5, oldestDays: 9, measured: 2, load: 11 });
  });

  it("names the in-progress column with the most total age the bottleneck", () => {
    const flows = columnFlows(
      [
        // A backlog piles up by design, so it is never the bottleneck.
        { kind: "incoming", items: [40, 40, 40] },
        { kind: "in-progress", items: [2, 2, 2] },
        { kind: "in-progress", items: [5, 4] },
        { kind: "outgoing", items: [30, 30] },
      ],
      age,
    );
    expect(flows.map((flow) => flow.bottleneck)).toEqual([false, false, true, false]);
  });

  it("names none with fewer than two measured cards or no age at all", () => {
    expect(
      columnFlows(
        [
          { kind: "in-progress", items: [30] },
          { kind: "in-progress", items: [0, 0] },
        ],
        age,
      ).some((flow) => flow.bottleneck),
    ).toBe(false);
  });

  it("leaves an unmeasured column empty", () => {
    expect(columnFlows([{ kind: "in-progress", items: [null] }], age)[0]).toEqual({
      measured: 0,
      averageDays: null,
      oldestDays: null,
      load: 0,
      bottleneck: false,
    });
  });
});

describe("formatting and order", () => {
  it("writes one decimal under ten days and whole days above", () => {
    expect(formatAverageDays(2.14)).toBe("2.1");
    expect(formatAverageDays(0)).toBe("0.0");
    expect(formatAverageDays(12.6)).toBe("13");
    expect(formatOldestDays(9.9)).toBe("9");
  });

  it("sorts oldest first with unknown ages last", () => {
    const sorted = [3, null, 9, 1].toSorted(byAgeOldestFirst((value: number | null) => value));
    expect(sorted).toEqual([9, 3, 1, null]);
  });
});
