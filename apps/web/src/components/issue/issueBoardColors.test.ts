import { describe, expect, it } from "vite-plus/test";

import {
  columnAccentClass,
  columnTones,
  personTintClass,
  priorityDotClass,
  priorityEdgeClass,
  priorityTone,
  typeIconClass,
} from "./issueBoardColors";

describe("columnTones", () => {
  it("colours columns by kind and order, never by name", () => {
    // The Web Team board: To Do, Ready for Dev, Dev In Progress, Code Review, Ready for Testing, Closed.
    const web = [
      { kind: "incoming" },
      { kind: "in-progress" },
      { kind: "in-progress" },
      { kind: "in-progress" },
      { kind: "in-progress" },
      { kind: "outgoing" },
    ] as const;
    expect(columnTones(web)).toEqual(["neutral", "blue", "amber", "violet", "teal", "green"]);
    // More in-progress columns than tones repeat them; a board of one kind still works.
    expect(
      columnTones(Array.from({ length: 5 }, () => ({ kind: "in-progress" as const }))),
    ).toEqual(["blue", "amber", "violet", "teal", "blue"]);
    expect(columnTones([{ kind: "outgoing" }, { kind: "incoming" }])).toEqual(["green", "neutral"]);
    expect(columnAccentClass("neutral")).toContain("border-t-muted-foreground");
  });
});

describe("priority colours", () => {
  it("maps P1 red, P2 orange, P3 blue, P4 and lower grey, and none to nothing", () => {
    expect([1, 2, 3, 4, 7].map(priorityTone)).toEqual(["red", "orange", "blue", "grey", "grey"]);
    expect(priorityTone(undefined)).toBeNull();
    expect(priorityTone(0)).toBeNull();
    expect(priorityEdgeClass(1)).toMatch(/^border-l-3 border-l-red-500 /);
    expect(priorityEdgeClass(undefined)).toBe("");
    expect(priorityDotClass(2)).toContain("forced-colors:bg-[CanvasText]");
    expect(priorityDotClass(null)).toBeNull();
  });

  it("tints only bug and story icons", () => {
    expect(typeIconClass("Bug")).toContain("text-red-600");
    expect(typeIconClass("User Story")).toContain("text-sky-600");
    expect(typeIconClass("Product Backlog Item")).toContain("text-sky-600");
    expect(typeIconClass("Task")).toBe("");
    expect(typeIconClass(undefined)).toBe("");
  });
});

describe("personTintClass", () => {
  it("gives a person the same tint every time, whatever the login's case", () => {
    expect(personTintClass("raj@acme.test")).toBe(personTintClass("RAJ@acme.test "));
    expect(personTintClass("raj@acme.test")).toMatch(/^bg-/);
  });

  it("spreads people over several tints", () => {
    const logins = [
      "raj@acme.test",
      "dana@acme.test",
      "pat@acme.test",
      "lee@acme.test",
      "sam@acme.test",
      "kim@acme.test",
    ];
    expect(new Set(logins.map(personTintClass)).size).toBeGreaterThan(2);
  });
});
