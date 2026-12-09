import type { AzureDevOpsTeamIteration, IssueListResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  countSprintEntries,
  effectiveCurrentSprint,
  orderSprints,
  resolveSprintPeek,
  resolveSprintTeam,
  sprintEndDay,
  sprintFilters,
  sprintItemCount,
  sprintPeekWindow,
} from "./sprintPeek.logic";

const sprint = (n: number, start?: string): AzureDevOpsTeamIteration => ({
  name: `Sprint ${n}`,
  path: `Web App\\Sprint ${n}`,
  ...(start ? { startDate: start } : {}),
});

// Sprint 3–6, Sprint 6 current, listed out of order as the server may hand them over.
const schedule = [
  sprint(5, "2026-10-17T00:00:00Z"),
  sprint(3, "2026-09-19T00:00:00Z"),
  sprint(6, "2026-10-31T00:00:00Z"),
  sprint(4, "2026-10-03T00:00:00Z"),
];

describe("orderSprints", () => {
  it("orders by start date, oldest first", () => {
    expect(orderSprints(schedule).map((s) => s.name)).toEqual([
      "Sprint 3",
      "Sprint 4",
      "Sprint 5",
      "Sprint 6",
    ]);
  });

  it("falls back to the finish date, then puts undated sprints last in natural order", () => {
    const ordered = orderSprints([
      sprint(10),
      { name: "Sprint 2", path: "Web App\\Sprint 2", finishDate: "2026-09-01T00:00:00Z" },
      sprint(9),
      sprint(1, "2026-08-01T00:00:00Z"),
    ]);
    expect(ordered.map((s) => s.name)).toEqual(["Sprint 1", "Sprint 2", "Sprint 9", "Sprint 10"]);
  });

  it("dates win over names", () => {
    const ordered = orderSprints([sprint(2, "2026-12-01T00:00:00Z"), sprint(1, "2027-01-01")]);
    expect(ordered.map((s) => s.name)).toEqual(["Sprint 2", "Sprint 1"]);
  });
});

describe("sprintPeekWindow", () => {
  it("shows the current sprint by default, with no next sprint when it is the last", () => {
    const window = sprintPeekWindow(schedule, "Sprint 6", null);
    expect(window?.shown?.name).toBe("Sprint 6");
    expect(window?.previous?.name).toBe("Sprint 5");
    expect(window?.next).toBeNull();
    expect(window?.isCurrent).toBe(true);
  });

  it("has both neighbours in the middle of the schedule", () => {
    const window = sprintPeekWindow(schedule, "Sprint 6", "Web App\\Sprint 4");
    expect(window?.shown?.name).toBe("Sprint 4");
    expect(window?.previous?.name).toBe("Sprint 3");
    expect(window?.next?.name).toBe("Sprint 5");
    expect(window?.isCurrent).toBe(false);
    expect(window?.current?.name).toBe("Sprint 6");
  });

  it("has no previous sprint at the first one", () => {
    const window = sprintPeekWindow(schedule, "Sprint 6", "Web App\\Sprint 3");
    expect(window?.previous).toBeNull();
    expect(window?.next?.name).toBe("Sprint 4");
  });

  it("matches the current sprint by its path's last segment too", () => {
    const window = sprintPeekWindow(
      [{ name: "S6", path: "Web App\\Sprint 6" }, sprint(5, "2026-10-17")],
      "Sprint 6",
      null,
    );
    expect(window?.shown?.path).toBe("Web App\\Sprint 6");
  });

  it("falls back to current when the picked sprint is gone", () => {
    expect(sprintPeekWindow(schedule, "Sprint 6", "Web App\\Sprint 1")?.isCurrent).toBe(true);
  });

  it("is null without a current sprint, or when the schedule lacks it and none has started", () => {
    const today = new Date(2026, 8, 1);
    expect(sprintPeekWindow(schedule, undefined, null, "current", { today })).toBeNull();
    expect(sprintPeekWindow(schedule, "Sprint 7", null, "current", { today })).toBeNull();
    expect(sprintPeekWindow([], "Sprint 6", null)).toBeNull();
  });

  it("finds the current sprint by its dates when the reported one is not listed", () => {
    const window = sprintPeekWindow(schedule, "Sprint 7", null, "current", {
      today: new Date(2026, 9, 20),
    });
    expect(window?.current?.name).toBe("Sprint 5");
  });

  it("is a single sprint with no neighbours when the team has only one", () => {
    const window = sprintPeekWindow([sprint(6)], "Sprint 6", null);
    expect(window?.previous).toBeNull();
    expect(window?.next).toBeNull();
  });
});

describe("sprintPeekWindow showing all work", () => {
  it("offers the sprint before the current one and the current one", () => {
    const window = sprintPeekWindow(schedule, "Sprint 6", null, "all");
    expect(window?.shown).toBeNull();
    expect(window?.previous?.name).toBe("Sprint 5");
    expect(window?.next?.name).toBe("Sprint 6");
    expect(window?.isCurrent).toBe(false);
    expect(window?.current?.name).toBe("Sprint 6");
  });

  it("has no previous sprint when the current one is the first", () => {
    const window = sprintPeekWindow(schedule, "Sprint 3", null, "all");
    expect(window?.previous).toBeNull();
    expect(window?.next?.name).toBe("Sprint 3");
  });

  it("moves like the filtered board once a sprint is picked", () => {
    const current = sprintPeekWindow(schedule, "Sprint 6", "Web App\\Sprint 6", "all");
    expect(current?.shown?.name).toBe("Sprint 6");
    expect(current?.isCurrent).toBe(true);
    expect(current?.next).toBeNull();
    const earlier = sprintPeekWindow(schedule, "Sprint 6", "Web App\\Sprint 5", "all");
    expect(earlier?.shown?.name).toBe("Sprint 5");
    expect(earlier?.previous?.name).toBe("Sprint 4");
    expect(earlier?.next?.name).toBe("Sprint 6");
  });

  it("falls back to all work when the picked sprint is gone", () => {
    expect(sprintPeekWindow(schedule, "Sprint 6", "Web App\\Sprint 1", "all")?.shown).toBeNull();
  });

  it("is still null when the schedule lacks the current sprint and none has started", () => {
    expect(
      sprintPeekWindow(schedule, "Sprint 9", null, "all", { today: new Date(2026, 8, 1) }),
    ).toBeNull();
  });
});

describe("resolveSprintTeam", () => {
  const teams = [
    { id: "00000000-0000-4000-8000-000000000a04", name: "Web Team" },
    { id: "00000000-0000-4000-8000-000000000a07", name: "Vantage Team" },
  ];

  it("finds the board picker's team by its name, without case", () => {
    expect(resolveSprintTeam(teams, { name: "vantage team" })?.id).toBe(teams[1]!.id);
    expect(resolveSprintTeam(teams, { name: " Web Team " })?.id).toBe(teams[0]!.id);
  });

  it("finds the filter's team by its id, without case", () => {
    expect(resolveSprintTeam(teams, { id: teams[0]!.id.toUpperCase() })?.name).toBe("Web Team");
  });

  it("takes an id where a name is expected", () => {
    expect(resolveSprintTeam(teams, { name: teams[1]!.id })?.name).toBe("Vantage Team");
  });

  it("prefers an id match to a name match", () => {
    const tricky = [...teams, { id: "11111111-1111-1111-1111-111111111111", name: teams[0]!.id }];
    expect(resolveSprintTeam(tricky, { id: teams[0]!.id })?.name).toBe("Web Team");
  });

  it("is undefined for an unknown team, no team, or no list", () => {
    expect(resolveSprintTeam(teams, { name: "Mobile Team" })).toBeUndefined();
    expect(resolveSprintTeam(teams, { name: null, id: undefined })).toBeUndefined();
    expect(resolveSprintTeam(undefined, { name: "Web Team" })).toBeUndefined();
  });
});

describe("sprintEndDay", () => {
  it("reads the finish day in UTC", () => {
    expect(sprintEndDay("2026-12-04T00:00:00Z")).toBe("4 Dec");
    expect(sprintEndDay("2026-12-04")).toBe("4 Dec");
  });

  it("is null without a usable date", () => {
    expect(sprintEndDay(undefined)).toBeNull();
    expect(sprintEndDay("soon")).toBeNull();
  });
});

describe("sprintFilters", () => {
  it("swaps the current-sprint team for the sprint's path and keeps the other filters", () => {
    const team = {
      id: "00000000-0000-4000-8000-000000000a01",
      name: "Web Team",
      host: "dev.azure.com",
      scope: "acme/Web App",
    };
    expect(
      sprintFilters(
        { currentIterationTeam: team, workItemType: ["Bug"], openIncludesResolved: true },
        "Web App\\Sprint 5",
      ),
    ).toEqual({
      workItemType: ["Bug"],
      openIncludesResolved: true,
      iterationPath: "Web App\\Sprint 5",
    });
  });

  it("keeps the key order the page uses, so the sliver's listing is the board's", () => {
    const filters = sprintFilters(
      { openIncludesResolved: true, workItemType: ["Bug"] },
      "Web App\\Sprint 5",
    );
    expect(Object.keys(filters)).toEqual(["workItemType", "iterationPath", "openIncludesResolved"]);
    expect(
      JSON.stringify({
        ...sprintFilters({ workItemType: ["Bug"] }, "Web App\\Sprint 5"),
        openIncludesResolved: true,
      }),
    ).toBe(JSON.stringify(filters));
  });

  it("works without earlier filters", () => {
    expect(sprintFilters(undefined, "Web App\\Sprint 4")).toEqual({
      iterationPath: "Web App\\Sprint 4",
    });
  });
});

describe("sprintItemCount", () => {
  it("marks a count with more to read", () => {
    expect(sprintItemCount(12, false)).toBe("12");
    expect(sprintItemCount(50, true)).toBe("50+");
  });
});

describe("countSprintEntries", () => {
  const entry = (tracker: string, scope: string) => ({ tracker, host: "dev.azure.com", scope });
  const answer = (entries: ReadonlyArray<object>, nextCursors: Record<string, string> = {}) =>
    ["env", { entries, nextCursors }] as unknown as readonly [unknown, IssueListResult];

  it("counts only the team's own Azure DevOps rows", () => {
    expect(
      countSprintEntries(
        [
          answer([
            entry("azure-devops", "acme/Web App"),
            entry("azure-devops", "ACME/web app"),
            entry("github", "acme/Web App"),
            entry("azure-devops", "acme/Other"),
          ]),
        ],
        { host: "dev.azure.com", scope: "acme/Web App" },
      ),
    ).toEqual({ count: 2, more: false });
  });

  it("notices a next page in the team's scope", () => {
    expect(
      countSprintEntries([answer([], { "dev.azure.com acme/Web App": "c1" })], {
        host: "dev.azure.com",
        scope: "acme/Web App",
      }),
    ).toEqual({ count: 0, more: true });
  });
});

// The live board: Web Team runs Sprint 0–9 with Sprint 9 current; Vantage Team stopped at
// Sprint 6, which Azure DevOps still reports as current.
const dated = (project: string, n: number, start: string, finish: string) => ({
  name: `Sprint ${n}`,
  path: `${project}\\Sprint ${n}`,
  startDate: `${start}T00:00:00Z`,
  finishDate: `${finish}T00:00:00Z`,
});
const WEB = {
  id: "00000000-0000-4000-8000-000000000a04",
  name: "Web Team",
  host: "dev.azure.com",
  scope: "acme/Vantage",
  currentIteration: { name: "Sprint 9" },
};
const VANTAGE = {
  id: "00000000-0000-4000-8000-000000000a05",
  name: "Vantage Team",
  host: "dev.azure.com",
  scope: "acme/Vantage",
  currentIteration: { name: "Sprint 6", finishDate: "2026-10-30T00:00:00Z" },
};
const WEB_SPRINTS = [
  dated("Vantage", 7, "2026-10-19", "2026-10-30"),
  dated("Vantage", 8, "2026-11-02", "2026-11-20"),
  dated("Vantage", 9, "2026-11-23", "2026-12-11"),
];
const VANTAGE_SPRINTS = [
  dated("Vantage", 5, "2026-10-05", "2026-10-16"),
  dated("Vantage", 6, "2026-10-19", "2026-10-30"),
];
const TODAY = new Date(2026, 11, 5);
const live = {
  teams: [VANTAGE, WEB],
  teamIterations: { [WEB.id]: WEB_SPRINTS, [VANTAGE.id]: VANTAGE_SPRINTS },
  filterTeam: undefined,
  boardTeam: "Web Team",
  pinnedTeamId: null,
  chosenPath: undefined,
  peekPath: null,
  today: TODAY,
};

describe("effectiveCurrentSprint", () => {
  it("moves past a reported sprint that has ended once a later one has started", () => {
    const schedule = [...VANTAGE_SPRINTS, dated("Vantage", 7, "2026-11-30", "2026-12-11")];
    expect(effectiveCurrentSprint(schedule, "Sprint 6", TODAY)?.name).toBe("Sprint 7");
  });

  it("takes the latest started sprint when none contains today", () => {
    const schedule = [...VANTAGE_SPRINTS, dated("Vantage", 7, "2026-11-02", "2026-11-13")];
    expect(effectiveCurrentSprint(schedule, "Sprint 6", TODAY)?.name).toBe("Sprint 7");
  });

  it("keeps a stale reported sprint when nothing later has started", () => {
    expect(effectiveCurrentSprint(VANTAGE_SPRINTS, "Sprint 6", TODAY)?.name).toBe("Sprint 6");
  });
});

describe("resolveSprintPeek", () => {
  it("peeks around a sprint chosen in the filters, in the board team's schedule", () => {
    const resolved = resolveSprintPeek({ ...live, chosenPath: "Vantage\\Sprint 8" });
    expect(resolved.mode).toBe("chosen");
    if (!("window" in resolved)) throw new Error("no window");
    expect(resolved.team.name).toBe("Web Team");
    expect(resolved.window.shown?.name).toBe("Sprint 8");
    expect(resolved.window.listed?.name).toBe("Sprint 8");
    expect(resolved.window.previous?.name).toBe("Sprint 7");
    expect(resolved.window.next?.name).toBe("Sprint 9");
    expect(resolved.window.isCurrent).toBe(false);
  });

  it("finds the chosen sprint in another team's schedule, without case or a leading separator", () => {
    const resolved = resolveSprintPeek({
      ...live,
      boardTeam: "Vantage Team",
      chosenPath: "\\vantage\\Iteration\\sprint 9",
    });
    if (!("window" in resolved)) throw new Error("no window");
    expect(resolved.team.name).toBe("Web Team");
    expect(resolved.window.shown?.name).toBe("Sprint 9");
    expect(resolved.window.isCurrent).toBe(true);
  });

  it("moves off the chosen sprint to a peeked one", () => {
    const resolved = resolveSprintPeek({
      ...live,
      chosenPath: "Vantage\\Sprint 9",
      peekPath: "Vantage\\Sprint 8",
      pinnedTeamId: WEB.id,
    });
    if (!("window" in resolved)) throw new Error("no window");
    expect(resolved.window.shown?.name).toBe("Sprint 8");
    expect(resolved.window.listed?.name).toBe("Sprint 9");
  });

  it("falls back to the team whose current sprint started last when the board team is unknown", () => {
    for (const boardTeam of ["Board Team From Columns", null]) {
      const resolved = resolveSprintPeek({ ...live, boardTeam });
      if (!("window" in resolved)) throw new Error("no window");
      expect(resolved.team.name).toBe("Web Team");
      expect(resolved.window.next?.name).toBe("Sprint 9");
    }
  });

  it("says when Azure DevOps sent no schedules", () => {
    expect(resolveSprintPeek({ ...live, teamIterations: {} })).toMatchObject({
      unavailable: { kind: "noSchedules" },
    });
    expect(resolveSprintPeek({ ...live, teamIterations: undefined })).toMatchObject({
      unavailable: { kind: "noSchedules" },
    });
  });

  it("says when no team resolves", () => {
    expect(
      resolveSprintPeek({
        ...live,
        teams: [{ ...WEB, currentIteration: undefined }],
        teamIterations: { [WEB.id]: [{ name: "Sprint 9", path: "Vantage\\Sprint 9" }] },
        boardTeam: "Ghost Team",
      }),
    ).toMatchObject({ unavailable: { kind: "noTeam", team: "Ghost Team" } });
  });

  it("says when the team has no schedule", () => {
    expect(
      resolveSprintPeek({
        ...live,
        teamIterations: { [WEB.id]: WEB_SPRINTS },
        boardTeam: "Vantage Team",
      }),
    ).toMatchObject({ unavailable: { kind: "noSchedule", team: "Vantage Team" } });
  });

  it("says when the team has no current sprint", () => {
    expect(
      resolveSprintPeek({
        ...live,
        teams: [{ ...WEB, currentIteration: { name: "Sprint 10" } }],
        today: new Date(2026, 8, 1),
      }),
    ).toMatchObject({ unavailable: { kind: "noCurrent", team: "Web Team" } });
  });

  it("says when the chosen sprint is in no team's schedule", () => {
    expect(resolveSprintPeek({ ...live, chosenPath: "Vantage\\Sprint 42" })).toMatchObject({
      mode: "chosen",
      unavailable: { kind: "chosenNotScheduled", sprint: "Sprint 42" },
    });
  });

  it("lists the reported sprint under the current-sprint filter even when it has gone stale", () => {
    const resolved = resolveSprintPeek({
      ...live,
      filterTeam: VANTAGE,
      teamIterations: {
        [VANTAGE.id]: [...VANTAGE_SPRINTS, dated("Vantage", 7, "2026-11-30", "2026-12-11")],
      },
    });
    if (!("window" in resolved)) throw new Error("no window");
    expect(resolved.window.listed?.name).toBe("Sprint 6");
    expect(resolved.window.shown?.name).toBe("Sprint 6");
    expect(resolved.window.isCurrent).toBe(false);
    expect(resolved.window.current?.name).toBe("Sprint 7");
    expect(resolved.window.next?.name).toBe("Sprint 7");
  });
});
