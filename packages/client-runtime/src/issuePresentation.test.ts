import type { IssueDetail, IssueState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueWriteAccess } from "./issuePresentation.ts";

const workflow: ReadonlyArray<IssueState> = [
  { category: "open", name: "Backlog" },
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "closed", name: "Done", closeReason: "completed" },
  { category: "closed", name: "Canceled", closeReason: "canceled" },
  { category: "closed", name: "Duplicate", closeReason: "duplicate" },
];

function issue(overrides: {
  writable?: boolean;
  setState?: boolean;
  states?: typeof workflow;
  comment?: boolean;
  locked?: boolean;
}) {
  return {
    writable: overrides.writable ?? true,
    state: { category: "open", name: "Todo" },
    states: overrides.states ?? workflow,
    capabilities: { comment: true },
    viewerPermissions: { setState: overrides.setState ?? true, comment: overrides.comment ?? true },
    locked: overrides.locked,
  } as unknown as IssueDetail;
}

describe("issueWriteAccess", () => {
  it("offers every other state of the issue's workflow, in the tracker's order", () => {
    expect(issueWriteAccess(issue({}), true).states.map((state) => state.name)).toEqual([
      "Backlog",
      "In Progress",
      "Done",
      "Canceled",
      "Duplicate",
    ]);
  });

  it("offers no state when the issue cannot be moved", () => {
    expect(issueWriteAccess(issue({ setState: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({ writable: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({}), false).states).toEqual([]);
    expect(issueWriteAccess(issue({ states: [] }), true).states).toEqual([]);
  });

  it("says a locked conversation is why the viewer cannot comment", () => {
    expect(issueWriteAccess(issue({ comment: false, locked: true }), true).commentBlocked).toBe(
      "This conversation is locked, so commenting is unavailable.",
    );
    expect(issueWriteAccess(issue({ comment: false }), true).commentBlocked).toBe(
      "You cannot comment here.",
    );
    expect(issueWriteAccess(issue({ locked: true }), true).commentBlocked).toBeNull();
  });
});
