import type { IssueWorkflowCategory } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { UNASSIGNED_PERSON } from "./issueBoard.logic";
import {
  isWaiting,
  median,
  peopleLoad,
  sortPeople,
  stageOf,
  weightOf,
  type PeopleItem,
} from "./peopleView.logic";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const CATEGORY: Record<string, IssueWorkflowCategory> = {
  New: "proposed",
  Active: "in-progress",
  Resolved: "resolved",
  Closed: "completed",
  Removed: "removed",
};

interface Item extends PeopleItem {
  readonly points?: number;
}

let nextId = 1;
function item(
  state: string,
  who: ReadonlyArray<string>,
  extra: Partial<Omit<Item, "state" | "assignees">> = {},
): Item {
  const key = String(nextId++);
  return {
    key,
    state: { name: state, category: state === "Closed" ? "closed" : "open" },
    assignees: who.map((login) => ({ login, name: login.split("@")[0]! })),
    updatedAt: "2026-12-04T00:00:00Z",
    ...extra,
  };
}

const load = (items: ReadonlyArray<Item>, viewer: string | null = null) =>
  peopleLoad({
    items,
    categoryOf: (entry) => CATEGORY[entry.state.name]!,
    sizeOf: (entry) => entry.points ?? null,
    viewer,
    now: NOW,
  });

describe("stageOf", () => {
  it("splits workflow categories into three stages and drops removed work", () => {
    expect(stageOf("proposed")).toBe("notStarted");
    expect(stageOf("in-progress")).toBe("inProgress");
    expect(stageOf("resolved")).toBe("inProgress");
    expect(stageOf("completed")).toBe("done");
    expect(stageOf("removed")).toBeNull();
  });
});

describe("isWaiting", () => {
  it("matches a Code Review or Ready for Testing column or state, nothing else", () => {
    expect(isWaiting(item("Active", [], { boardColumn: "Code Review" }))).toBe(true);
    expect(isWaiting(item("Ready for Testing", []))).toBe(true);
    expect(isWaiting(item("Active", [], { boardColumn: "Dev In Progress" }))).toBe(false);
    expect(isWaiting(item("Active", [], { boardColumn: "Reviewed code" }))).toBe(false);
  });
});

describe("median and weightOf", () => {
  it("takes the middle value, or the mean of the two middle ones", () => {
    expect(median([])).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it("calls a load Heavy above 1.5x the median and Light at half or less", () => {
    expect(weightOf(7, 4)).toBe("heavy");
    expect(weightOf(6, 4)).toBeNull();
    expect(weightOf(3, 4)).toBeNull();
    expect(weightOf(2, 4)).toBe("light");
    expect(weightOf(0, 4)).toBe("light");
    expect(weightOf(9, null)).toBeNull();
    expect(weightOf(9, 0)).toBeNull();
  });
});

describe("peopleLoad", () => {
  it("groups by assignee and splits counts and points by stage", () => {
    const result = load([
      item("New", ["ana@x.io"], { points: 3 }),
      item("Active", ["ana@x.io"], { points: 5 }),
      item("Resolved", ["ana@x.io"]),
      item("Closed", ["ana@x.io"], { points: 2 }),
      item("Removed", ["ana@x.io"], { points: 8 }),
      item("New", []),
    ]);
    const ana = result.people.find((person) => person.key === "ana@x.io")!;
    expect(ana).toMatchObject({
      count: 4,
      notStarted: 1,
      inProgress: 2,
      done: 1,
      open: 3,
      points: 10,
      name: "ana",
    });
    expect(ana.stages.inProgress.map((entry) => entry.state.name)).toEqual(["Active", "Resolved"]);
    const nobody = result.people.find((person) => person.key === UNASSIGNED_PERSON)!;
    expect(nobody).toMatchObject({ login: null, count: 1, points: null, weight: null });
    expect(result.team).toMatchObject({ count: 5, notStarted: 2, inProgress: 2, done: 1 });
  });

  it("counts an item with two assignees in both rows but once in the team totals", () => {
    const result = load([item("Active", ["ana@x.io", "bo@x.io"], { points: 5 })]);
    expect(result.people.map((person) => person.count)).toEqual([1, 1]);
    expect(result.team).toMatchObject({ count: 1, points: 5 });
  });

  it("orders each stage by priority, highest first", () => {
    const result = load([
      item("New", ["ana@x.io"], { priority: 3 }),
      item("New", ["ana@x.io"]),
      item("New", ["ana@x.io"], { priority: 1 }),
    ]);
    expect(result.people[0]!.stages.notStarted.map((entry) => entry.priority)).toEqual([
      1,
      3,
      undefined,
    ]);
  });

  it("weighs assigned people against the median of open items, done work aside", () => {
    const work = (login: string, open: number, done = 0) => [
      ...Array.from({ length: open }, () => item("Active", [login])),
      ...Array.from({ length: done }, () => item("Closed", [login])),
    ];
    const result = load([
      ...work("ana@x.io", 9),
      ...work("bo@x.io", 4, 6),
      ...work("cy@x.io", 4),
      ...work("di@x.io", 1),
      ...Array.from({ length: 20 }, () => item("New", [])),
    ]);
    expect(result.median).toBe(4);
    const weights = Object.fromEntries(result.people.map((person) => [person.key, person.weight]));
    expect(weights).toEqual({
      "ana@x.io": "heavy",
      "bo@x.io": null,
      "cy@x.io": null,
      "di@x.io": "light",
      [UNASSIGNED_PERSON]: null,
    });
  });

  it("gives no weights to fewer than three assigned people", () => {
    const result = load([
      item("Active", ["ana@x.io"]),
      ...Array(5)
        .fill(0)
        .map(() => item("Active", ["bo@x.io"])),
    ]);
    expect(result.median).toBeNull();
    expect(result.people.every((person) => person.weight === null)).toBe(true);
  });

  it("flags idle in-progress work, P1–2 not started, and work waiting on others", () => {
    const stale = "2026-11-20T00:00:00Z";
    const result = load([
      item("Active", ["ana@x.io"], { updatedAt: stale }),
      item("New", ["ana@x.io"], { updatedAt: stale }),
      item("New", ["ana@x.io"], { priority: 1 }),
      item("New", ["ana@x.io"], { priority: 2 }),
      item("New", ["ana@x.io"], { priority: 3 }),
      item("Active", ["ana@x.io"], { priority: 1 }),
      item("Active", ["ana@x.io"], { boardColumn: "Code Review" }),
      item("Ready for Testing", ["ana@x.io"]),
    ]);
    const { signals } = result.people[0]!;
    expect(signals.idle).toHaveLength(1);
    expect(signals.urgentNotStarted.map((entry) => entry.priority)).toEqual([1, 2]);
    expect(signals.waiting).toHaveLength(2);
  });

  it('marks the viewer by login, including Azure\'s "Name <email>" form', () => {
    const result = load(
      [item("Active", ["Raj Kumar <raj@x.io>"]), item("Active", ["bo@x.io"])],
      "raj@x.io",
    );
    expect(result.people.map((person) => person.me)).toEqual([true, false]);
  });
});

describe("sortPeople", () => {
  const people = load(
    [
      item("Active", ["bo@x.io"]),
      item("Active", ["cy@x.io"]),
      item("Active", ["cy@x.io"]),
      item("Closed", ["cy@x.io"]),
      item("Active", ["al@x.io"]),
      item("Active", ["al@x.io"]),
      item("Active", ["me@x.io"]),
      item("New", []),
      item("New", []),
      item("New", []),
    ],
    "me@x.io",
  ).people;

  it("puts the viewer first and the unassigned last, by open load then items then name", () => {
    expect(sortPeople(people, "load").map((person) => person.name || "-")).toEqual([
      "me",
      "cy",
      "al",
      "bo",
      "-",
    ]);
  });

  it("or by name, keeping the viewer first and the unassigned last", () => {
    expect(sortPeople(people, "name").map((person) => person.name || "-")).toEqual([
      "me",
      "al",
      "bo",
      "cy",
      "-",
    ]);
  });
});
