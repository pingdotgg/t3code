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

  it("allows nothing on a saved copy", () => {
    const can = { comment: true, edit: true, labels: true, assignees: true, reactions: true };
    const answer = {
      ...issue({}),
      capabilities: can,
      viewerPermissions: { ...can, setState: true },
    } as unknown as IssueDetail;
    const writes = (detail: IssueDetail) => {
      const { blocked: _, states, ...access } = issueWriteAccess(detail, true);
      return [...Object.values(access), states.length > 0];
    };
    expect(writes(answer)).not.toContain(false);
    const savedCopy = { ...answer, savedCopy: true };
    expect(writes(savedCopy)).not.toContain(true);
  });
});
