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
  it("shows a refresh message when the tracker cannot determine comment visibility", () => {
    const ordinary: IssueDetail = {
      ...issue({}),
      capabilities: { ...issue({}).capabilities, comment: true },
      viewerPermissions: { ...issue({}).viewerPermissions, comment: true },
    };
    expect(issueWriteAccess(ordinary, true)).toMatchObject({ comment: true, commentBlocked: null });
    expect(
      issueWriteAccess(
        {
          ...ordinary,
          viewerPermissions: { ...ordinary.viewerPermissions, comment: false },
          commentAudienceUnknown: true,
        },
        true,
      ),
    ).toMatchObject({
      comment: false,
      commentBlocked: "Comment visibility is unknown. Refresh the issue and try again.",
    });
  });

  it("offers no state when the issue cannot be moved", () => {
    expect(issueWriteAccess(issue({ setState: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({ writable: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({}), false).states).toEqual([]);
    expect(issueWriteAccess(issue({ states: [] }), true).states).toEqual([]);
  });
});
