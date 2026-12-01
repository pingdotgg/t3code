import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boundIssueTrackerScopes,
  issueTrackerBindingLabel,
  issueTrackerBindingFor,
  issueTrackerScopeOptions,
  issueTrackerTypedScope,
} from "./issueTrackers.ts";

describe("issueTrackerScopeOptions", () => {
  it("offers no new team once the binding is full, and keeps bound ones removable", () => {
    const tracker = {
      tracker: IssueTrackerKind.make("linear"),
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
      connected: true,
      account: "demo",
      detail: null,
      scopes: [
        { key: "ENG", name: "Engineering" },
        { key: "OPS", name: "Operations" },
      ],
    };
    const full = [
      "ENG",
      ...Array.from({ length: MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES }, (_, i) => `T${i}`),
    ];
    const options = issueTrackerScopeOptions(tracker, full);
    expect(options.find((scope) => scope.key === "OPS")?.addable).toBe(false);
    expect(options.find((scope) => scope.key === "ENG")?.addable).toBe(true);
    expect(options.find((scope) => scope.key === "T0")).toEqual({
      key: "T0",
      name: "T0",
      addable: true,
    });
    expect(issueTrackerScopeOptions(tracker, ["ENG"]).every((scope) => scope.addable)).toBe(true);
  });
});

describe("issueTrackerTypedScope", () => {
  const options = [
    { key: "ENG", name: "Engineering", addable: true },
    { key: "OPS", name: "Operations", addable: true },
  ];

  it("offers a key the tracker did not list, uppercased like the tracker reads it", () => {
    expect(issueTrackerTypedScope(options, [], "  yuzu ")).toEqual({ key: "YUZU", addable: true });
  });

  it("offers nothing for a blank entry, a listed key in any case, or text with spaces", () => {
    expect(issueTrackerTypedScope(options, [], "   ")).toBeNull();
    expect(issueTrackerTypedScope(options, [], "eng")).toBeNull();
    expect(issueTrackerTypedScope(options, [], "Platform team")).toBeNull();
  });

  it("cannot be added once the binding is full", () => {
    const full = Array.from({ length: MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES + 1 }, (_, i) => `T${i}`);
    expect(issueTrackerTypedScope(options, full, "YUZU")).toEqual({ key: "YUZU", addable: false });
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

describe("issueTrackerBindingLabel", () => {
  const tracker = { scopes: [{ key: "ENG", name: "Engineering" }] };

  it("names the first pick and counts the rest", () => {
    expect(issueTrackerBindingLabel(tracker, [])).toBe("Not bound");
    expect(issueTrackerBindingLabel(tracker, ["ENG"])).toBe("Engineering");
    expect(issueTrackerBindingLabel(tracker, ["ENG", "YUZU", "OPS"])).toBe("Engineering +2");
    expect(issueTrackerBindingLabel(tracker, ["YUZU", "ENG"])).toBe("YUZU +1");
  });
});
