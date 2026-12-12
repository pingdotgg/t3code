import { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boundIssueTrackerScopes,
  issueTrackerBindingFor,
  manualIssueTrackerScope,
} from "./issueTrackers.ts";

describe("manualIssueTrackerScope", () => {
  it("offers an unlisted key once, however it is typed", () => {
    expect(manualIssueTrackerScope(["ENG"], " plat ")).toBe("PLAT");
    expect(manualIssueTrackerScope(["ENG"], "eng")).toBeNull();
    expect(manualIssueTrackerScope(["ENG"], "platform team")).toBeNull();
    expect(manualIssueTrackerScope(["ENG"], "  ")).toBeNull();
    expect(manualIssueTrackerScope(["ENG"], "(a*)*b")).toBeNull();
  });
});

describe("boundIssueTrackerScopes", () => {
  it("keeps each account's teams apart, and binds new picks with that account", () => {
    const tracker = IssueTrackerKind.make("linear");
    const second = { tracker, accountId: IssueTrackerAccountId.make("second") };
    const binding = issueTrackerBindingFor(second, [], ["ENG", "OPS"]) ?? undefined;
    expect(binding).toEqual({ ...second, scope: "ENG", additionalScopes: ["OPS"] });
    expect(boundIssueTrackerScopes(second, binding)).toEqual(["ENG", "OPS"]);
    expect(boundIssueTrackerScopes({ tracker }, binding)).toEqual([]);
  });
});
