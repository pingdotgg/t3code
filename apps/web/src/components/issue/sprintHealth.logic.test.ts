import type { IssueHistory, IssueHistoryTransition } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  calendarDay,
  daysBetween,
  enteredAt,
  sizeOf,
  valueAt,
  workingDaysBetween,
} from "./boardHistory.logic";
import {
  idealRemaining,
  sprintDayProgress,
  sprintHealth,
  type CategoryOf,
  type HealthItem,
} from "./sprintHealth.logic";

/** A local time in November 2026; the 2nd is a Monday. */
const nov = (day: number, hour = 10) => new Date(2026, 10, day, hour).getTime();
const iso = (day: number, hour = 10) => new Date(nov(day, hour)).toISOString();
const step = (
  day: number,
  field: IssueHistoryTransition["field"],
  from: string | null,
  to: string | null,
  hour = 10,
): IssueHistoryTransition => ({ at: iso(day, hour), field, from, to });
const history = (
  key: string,
  transitions: ReadonlyArray<IssueHistoryTransition>,
  storyPoints?: number,
): IssueHistory => ({
  key,
  revisionCount: transitions.length,
  transitions,
  ...(storyPoints === undefined ? {} : { storyPoints }),
});

const S6 = "Web App\\Sprint 6";
const S7 = "Web App\\Sprint 7";
const SPRINT = {
  name: "Sprint 7",
  path: S7,
  startDate: "2026-11-02T00:00:00Z",
  finishDate: "2026-11-13T00:00:00Z",
};
const PREVIOUS = { name: "Sprint 6", path: S6 };

const categoryOf: CategoryOf = (_item, state) =>
  state === "New" ? "proposed" : state === "Done" ? "completed" : "in-progress";

interface Item extends HealthItem {
  readonly history?: IssueHistory;
}

const ITEMS: ReadonlyArray<Item> = [
  {
    // Planned in, started and finished in the sprint.
    key: "1",
    createdAt: iso(1),
    priority: 2,
    state: { name: "Done" },
    history: history(
      "1",
      [
        step(1, "state", null, "New"),
        step(1, "iteration", null, S7),
        step(3, "state", "New", "Active"),
        step(5, "state", "Active", "Done"),
      ],
      3,
    ),
  },
  {
    // Left over from Sprint 6, moved in on the first morning.
    key: "2",
    createdAt: new Date(2026, 9, 20).toISOString(),
    priority: 3,
    state: { name: "Active" },
    history: history(
      "2",
      [
        { at: new Date(2026, 9, 20).toISOString(), field: "iteration", from: null, to: S6 },
        step(2, "iteration", S6, S7),
      ],
      5,
    ),
  },
  {
    // Filed straight into the sprint mid-way, and not started.
    key: "3",
    createdAt: iso(6),
    priority: 1,
    state: { name: "New" },
    history: history("3", [step(6, "state", null, "New"), step(6, "iteration", null, S7)], 2),
  },
  // No history could be read: it counts as it is now, from when it was created.
  { key: "4", createdAt: new Date(2026, 9, 1).toISOString(), state: { name: "Active" } },
];

const health = (now: number, items = ITEMS) =>
  sprintHealth({
    items,
    historyOf: (item) => item.history,
    sprint: SPRINT,
    previous: PREVIOUS,
    categoryOf,
    now,
  });

describe("calendar days", () => {
  it("reads a sprint date as its calendar day, whatever the time zone", () => {
    expect(calendarDay("2026-11-02T00:00:00Z")).toBe(new Date(2026, 10, 2).getTime());
    expect(calendarDay("2026-11-02")).toBe(new Date(2026, 10, 2).getTime());
    expect(calendarDay(undefined)).toBeNull();
    expect(calendarDay("soon")).toBeNull();
  });

  it("counts Monday to Friday as working days, both ends included", () => {
    expect(workingDaysBetween(nov(2, 0), nov(13, 0))).toBe(10);
    expect(workingDaysBetween(nov(7, 0), nov(8, 0))).toBe(0);
    expect(workingDaysBetween(nov(11, 0), nov(13, 0))).toBe(3);
    expect(daysBetween(nov(2, 0), nov(4, 0))).toHaveLength(3);
  });
});

describe("valueAt", () => {
  const h = history("1", [
    step(3, "boardColumn", null, "To Do"),
    step(5, "boardColumn", "To Do", "Doing"),
    step(8, "assignee", "theo", null),
  ]);

  it("is the last change at or before the moment", () => {
    expect(valueAt(h, "boardColumn", nov(5, 10), "Review")).toBe("Doing");
    expect(valueAt(h, "boardColumn", nov(4), "Review")).toBe("To Do");
  });

  it("is what the first later change replaced, before any change", () => {
    expect(valueAt(h, "assignee", nov(7), "x")).toBe("theo");
    expect(valueAt(h, "boardColumn", nov(1), "Review")).toBeNull();
  });

  it("keeps a cleared value cleared, and falls back to the current value without history", () => {
    expect(valueAt(h, "assignee", nov(9), "x")).toBeNull();
    expect(valueAt(h, "state", nov(9), "Active")).toBe("Active");
    expect(valueAt(undefined, "state", nov(9), "Active")).toBe("Active");
  });

  it("knows when the value held then was entered", () => {
    expect(enteredAt(h, "boardColumn", nov(6))).toBe(nov(5));
    expect(enteredAt(h, "boardColumn", nov(2))).toBeNull();
  });

  it("sizes by story points, else effort", () => {
    expect(sizeOf(history("1", [], 3))).toBe(3);
    expect(sizeOf({ ...history("1", []), effort: 8 })).toBe(8);
    expect(sizeOf(undefined)).toBeNull();
  });
});

describe("sprintHealth", () => {
  it("burns down by count and points, one point per day through today", () => {
    const result = health(nov(11, 12))!;
    expect(result.phase).toBe("active");
    expect(result.burndown.map((day) => day.day)).toEqual(
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((day) => nov(day, 0)),
    );
    expect(result.burndown.map((day) => day.remaining)).toEqual([3, 3, 3, 2, 3, 3, 3, 3, 3, 3]);
    expect(result.burndown.map((day) => day.remainingPoints)).toEqual([
      8, 8, 8, 5, 7, 7, 7, 7, 7, 7,
    ]);
    expect(result.hasPoints).toBe(true);
  });

  it("counts work added after the first day, and work carried over from the last sprint", () => {
    const result = health(nov(11, 12))!;
    expect(result.scopeAdded).toEqual({ count: 1, points: 2 });
    expect(result.carriedOver).toEqual({ count: 1, points: 5 });
  });

  it("lists P1–P2 work not started once 3 working days are left", () => {
    const result = health(nov(11, 12))!;
    expect(result.daysLeft).toBe(3);
    expect(result.atRisk.map((item) => item.key)).toEqual(["3"]);
    // With 4 days left nothing is at risk yet.
    expect(health(nov(10, 12))!.atRisk).toEqual([]);
  });

  it("before the sprint starts: no burndown, every working day left, nothing at risk", () => {
    const result = health(nov(1, 12))!;
    expect(result.phase).toBe("upcoming");
    expect(result.burndown).toEqual([]);
    expect(result.daysLeft).toBe(10);
    expect(result.atRisk).toEqual([]);
  });

  it("after the sprint: the whole sprint, no days left", () => {
    const result = health(nov(20, 12))!;
    expect(result.phase).toBe("ended");
    expect(result.burndown).toHaveLength(12);
    expect(result.daysLeft).toBe(0);
    expect(result.atRisk).toEqual([]);
  });

  it("is absent for a sprint without dates", () => {
    expect(
      sprintHealth({
        items: ITEMS,
        historyOf: () => undefined,
        sprint: { name: "Sprint 7", path: S7 },
        previous: null,
        categoryOf,
        now: nov(11),
      }),
    ).toBeNull();
  });

  it("says there are no points when no item has a size", () => {
    expect(health(nov(11, 12), [ITEMS[3]!])!.hasPoints).toBe(false);
  });

  it("leaves out a day an item spent in another sprint", () => {
    const moved: Item = {
      key: "5",
      createdAt: iso(1),
      state: { name: "Active" },
      history: history("5", [step(1, "iteration", null, S7), step(4, "iteration", S7, S6)]),
    };
    const result = health(nov(5, 12), [moved])!;
    expect(result.burndown.map((day) => day.remaining)).toEqual([1, 1, 0, 0]);
  });
});

describe("idealRemaining", () => {
  it("runs evenly from the start to none on the last day", () => {
    expect(idealRemaining(10, 0, 11)).toBe(10);
    expect(idealRemaining(10, 5, 11)).toBe(5);
    expect(idealRemaining(10, 10, 11)).toBe(0);
    expect(idealRemaining(10, 0, 1)).toBe(0);
  });
});

describe("sprintDayProgress", () => {
  // Mon 23 Nov – Fri 4 Dec 2026: ten working days over two weeks.
  const sprint = { startDate: "2026-11-23T00:00:00Z", finishDate: "2026-12-04T00:00:00Z" };
  const dec = (day: number, hour = 10) => new Date(2026, 11, day, hour).getTime();

  it("counts today as day d of the working days, weekends left out", () => {
    const progress = sprintDayProgress(sprint, nov(25));
    expect(progress?.phase).toBe("active");
    expect(progress?.day).toBe(3);
    expect(progress?.days).toHaveLength(10);
    expect(progress?.days.slice(0, 4).map((entry) => entry.state)).toEqual([
      "past",
      "past",
      "today",
      "future",
    ]);
  });

  it("holds at the Friday before over a mid-sprint weekend, with no day highlighted", () => {
    const progress = sprintDayProgress(sprint, nov(28));
    expect(progress?.day).toBe(5);
    expect(progress?.days.some((entry) => entry.state === "today")).toBe(false);
    expect(progress?.days.filter((entry) => entry.state === "past")).toHaveLength(5);
  });

  it("reads the last day as day N/N", () => {
    const progress = sprintDayProgress(sprint, dec(4, 18));
    expect(progress?.phase).toBe("active");
    expect(progress?.day).toBe(10);
    expect(progress?.days.at(-1)?.state).toBe("today");
  });

  it("is upcoming before the first working day, even on a weekend start", () => {
    expect(sprintDayProgress(sprint, nov(20))).toMatchObject({
      phase: "upcoming",
      day: 0,
      startsOn: nov(23, 0),
    });
    const weekendStart = { startDate: "2026-11-21", finishDate: "2026-12-04" };
    expect(sprintDayProgress(weekendStart, nov(22))).toMatchObject({
      phase: "upcoming",
      startsOn: nov(23, 0),
    });
  });

  it("is ended after the last day, every day past", () => {
    const progress = sprintDayProgress(sprint, dec(7));
    expect(progress?.phase).toBe("ended");
    expect(progress?.day).toBe(10);
    expect(progress?.endsOn).toBe(dec(4, 0));
    expect(progress?.days.every((entry) => entry.state === "past")).toBe(true);
  });

  it("has no progress without dates or working days", () => {
    expect(sprintDayProgress({ startDate: "2026-11-23" }, nov(25))).toBeNull();
    expect(
      sprintDayProgress({ startDate: "2026-11-28", finishDate: "2026-11-29" }, nov(25)),
    ).toBeNull();
  });
});
