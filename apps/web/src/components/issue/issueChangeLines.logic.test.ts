import type { IssueEvent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueChangeLines, sprintDates, sprintOfRuns } from "./issueChangeLines.logic";

const event = (partial: Partial<IssueEvent> & Pick<IssueEvent, "kind">): IssueEvent =>
  ({
    id: "e",
    actor: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    detail: null,
    ...partial,
  }) as IssueEvent;

describe("issueChangeLines", () => {
  it("reads an unassign then an assign as one move", () => {
    expect(
      issueChangeLines([
        event({ kind: "unassigned", detail: "a" }),
        event({ kind: "assigned", detail: "b" }),
      ]),
    ).toEqual([{ kind: "field", field: "assignee", named: false, from: "a", to: "b" }]);
  });

  it("groups links of a kind and keeps moved fields on their own rows", () => {
    const lines = issueChangeLines([
      event({
        kind: "edited",
        changes: [
          { field: "Board column", previous: "Dev", value: "Review" },
          { field: "Tested by", value: "#1", link: true },
          { field: "Tested by", value: "#2", link: true },
        ],
      }),
    ]);
    expect(lines).toEqual([
      { kind: "field", field: "Board column", named: true, from: "Dev", to: "Review" },
      { kind: "link", added: true, field: "Tested by", targets: ["#1", "#2"] },
    ]);
  });

  it("keeps the sentence for events with no field", () => {
    const renamed = event({ kind: "renamed", detail: "New" });
    expect(issueChangeLines([renamed])).toEqual([{ kind: "sentence", event: renamed }]);
  });

  it("puts each run in the sprint in effect, earlier ones in the sprint the first move left", () => {
    const move = (previous: string, value: string) => [
      event({ kind: "edited", changes: [{ field: "Iteration", previous, value }] }),
    ];
    expect(
      sprintOfRuns([
        [event({ kind: "created", detail: "New" })],
        move("S8", "S9"),
        [],
        move("S9", "S10"),
      ]),
    ).toEqual(["S8", "S9", "S9", "S10"]);
    expect(sprintOfRuns([[event({ kind: "created", detail: "New" })]])).toEqual([null]);
  });

  it("dates a sprint from the schedules, or says nothing without dates", () => {
    const schedules = [
      { name: "Sprint 9", startDate: "2026-11-24T00:00:00Z", finishDate: "2026-12-07T00:00:00Z" },
      { name: "Sprint 10" },
    ];
    expect(sprintDates(schedules, "sprint 9")).toMatch(/24.+–.+7/);
    expect(sprintDates(schedules, "Sprint 10")).toBeNull();
    expect(sprintDates(schedules, "Sprint 11")).toBeNull();
  });
});
