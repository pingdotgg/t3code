import type { IssueDetail, IssueEvent, IssueState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueEventSentence, issueWriteAccess } from "./issuePresentation.ts";

const workflow: ReadonlyArray<IssueState> = [
  { category: "open", name: "Backlog" },
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "closed", name: "Done", closeReason: "completed" },
  { category: "closed", name: "Canceled", closeReason: "canceled" },
  { category: "closed", name: "Duplicate", closeReason: "duplicate" },
];

function issue(overrides: { writable?: boolean; setState?: boolean; states?: typeof workflow }) {
  return {
    writable: overrides.writable ?? true,
    state: { category: "open", name: "Todo" },
    states: overrides.states ?? workflow,
    capabilities: {},
    viewerPermissions: { setState: overrides.setState ?? true },
  } as unknown as IssueDetail;
}

describe("issueWriteAccess", () => {
  it("offers no state when the issue cannot be moved", () => {
    expect(issueWriteAccess(issue({ setState: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({ writable: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({}), false).states).toEqual([]);
    expect(issueWriteAccess(issue({ states: [] }), true).states).toEqual([]);
  });
});

describe("issueEventSentence", () => {
  const event = (overrides: Partial<IssueEvent>): IssueEvent => ({
    id: "e1",
    kind: "state-changed",
    actor: null,
    createdAt: "2026-07-03T00:00:00Z",
    detail: "Active",
    ...overrides,
  });

  it("shows both ends of a state change when the tracker names the state it left", () => {
    expect(issueEventSentence(event({ previous: "New" }))).toBe("State: New → Active");
    expect(issueEventSentence(event({ kind: "closed", detail: "Done", previous: "Active" }))).toBe(
      "State: Active → Done",
    );
    expect(
      issueEventSentence(event({ kind: "reopened", detail: "Active", previous: "Done" })),
    ).toBe("State: Done → Active");
  });

  it("says who created the item and the state it started in", () => {
    expect(issueEventSentence(event({ kind: "created", detail: "New" }))).toBe(
      "created this in New",
    );
    expect(issueEventSentence(event({ kind: "created", detail: null }))).toBe("created this");
  });

  it("reads an edit as one clause: moved values under one verb, then the rest", () => {
    expect(
      issueEventSentence(
        event({
          kind: "edited",
          detail: null,
          changes: [
            { field: "Iteration", previous: "Sprint 8", value: "Sprint 9" },
            { field: "Story Points", value: "5" },
            { field: "Priority", previous: "3", value: "2" },
            { field: "Severity", previous: "2 - High" },
            { field: "Description" },
            { field: "Pull request", value: "!1416", link: true },
            { field: "Related", previous: "#926", link: true },
          ],
        }),
      ),
    ).toBe(
      "updated Iteration Sprint 8 → Sprint 9, Priority 3 → 2, set Story Points to 5, " +
        "cleared Severity, edited the description, linked pull request !1416, unlinked related #926",
    );
    expect(issueEventSentence(event({ kind: "edited", detail: null }))).toBe("edited this");
  });

  it("lists links of one kind in one clause, the rest as a count past the limit", () => {
    const linked = event({
      kind: "edited",
      detail: null,
      changes: ["#2333", "#2334", "#2335", "#2336", "#2337", "#2333"].map((value) => ({
        field: "Tested By",
        value,
        link: true,
      })),
    });
    expect(issueEventSentence(linked)).toBe("linked tested by #2333, #2334, #2335, #2336, #2337");
    expect(issueEventSentence(linked, undefined, { maxLinks: 4 })).toBe(
      "linked tested by #2333, #2334, #2335, #2336 +1 more",
    );
  });

  it("keeps the one-ended sentence where the tracker names only the new state", () => {
    expect(issueEventSentence(event({}))).toBe("moved this to Active");
    expect(issueEventSentence(event({ kind: "reopened", detail: null }))).toBe("reopened this");
  });

  it("ignores a previous value on an event that is not a state change", () => {
    expect(issueEventSentence(event({ kind: "renamed", detail: "New", previous: "Old" }))).toBe(
      "renamed this to “New”",
    );
  });
});
